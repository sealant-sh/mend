import { createWriteStream } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { pipeline } from "node:stream/promises";

import type {
  OrganizationSettingsRepo,
  HotWorkspacesRepo,
  OrganizationMembersRepo,
  ExecutorRetirementsRepo,
  SharedConversationsRepo,
  LinuxIdentitiesRepo,
  AgentMemoryHomesRepo,
  CaptureRetentionRepo,
  SessionListsRepo,
  SessionExecutorEvidenceRepo,
  SessionExecutorsRepo,
  SessionCaptureDrainsRepo,
  WorktreesRepo,
} from "@mend/db";
import {
  SessionLaunchRecordsRepo,
  SessionsRepo,
  SessionLifecycleRepo,
  SessionChannelTokensRepo,
  UserGitAuthorRepo,
  SessionProcessObservationsRepo,
  SessionProcessesRepo,
  type HarnessLayoutsRepo,
  UserAgentLoginsRepo,
  type SessionHistoryRepo,
  ProjectRepositories,
} from "@mend/db";
import type { ProjectNotFoundError } from "@mend/db";
import { type Session, type SessionProcess, agentProcessesOf } from "@mend/domain/workbench";
import type { NetworkConfig } from "@mend/network";
import { PersonLayoutPlatform, type SealantPlatformServices } from "@mend/sealant";
import type { DeploymentConfig } from "@mend/store";
import {
  processStatePathOf,
  harnessHomePathOf,
  BlobStore,
  readCaptureFile,
  sessionStatePathOf,
} from "@mend/store";
import { Effect, Clock, Context, Layer } from "effect";

import type { CaptureRuntime } from "../../capture-runtime.ts";
import { CaptureDrainPolicy } from "../../capture-runtime.ts";
import { HarnessLayoutConfig } from "../../harness-layout-steps.ts";
import {
  HARNESS_STATE,
  HarnessStateIOError,
  HarnessStateCommandError,
  type HarnessStateManifest,
  type LocatedHarnessState,
  locateLiveTranscript,
  hasLiveConversation,
  locateHarnessState,
} from "../../harness-state.ts";
import type { HarnessStateNotFoundError } from "../../harness-state.ts";
import type { HarnessStateInvalidError } from "../../harness-state.ts";
import { cursorAtEndOf } from "../../native-backfill.ts";
import { ingestNativeSession } from "../../native-convert.ts";
import {
  readOpencodeHome,
  readOpencodeLaunchSnapshot,
  OPENCODE_DATABASE,
} from "../../opencode-state.ts";
import { underPlace } from "../../person-readers.ts";
import { SessionRepository } from "../../session-repository.ts";
import { capturedOpencode } from "../executors.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { SessionPrincipals } from "../principals.ts";
import { SessionScopeRegistry } from "../session-scope-registry.ts";
import { CapturedHomes } from "./captured-homes.ts";

/** What CaptureHarvests offers the rest of the engine. */
export interface CaptureHarvestsShape {
  readonly harvestFromCapture: (
    session: Session,
    agent: SessionProcess,
    onlyConversation?: string | null,
  ) => Effect.Effect<
    {
      stateDir: string;
      manifest: {
        readonly harness: string;
        readonly providerSessionId: string | null;
        readonly capturedAt: string;
      };
    } | null,
    ProjectNotFoundError | HarnessStateIOError | HarnessStateCommandError
  >;
  readonly harvestFromHarnessHome: (session: Session) => Effect.Effect<
    {
      stateDir: string;
      manifest: {
        readonly harness: string;
        readonly providerSessionId: string | null;
        readonly capturedAt: string;
      };
    } | null,
    ProjectNotFoundError | HarnessStateIOError | HarnessStateCommandError
  >;
  readonly classifyTranscript: (
    agentProcess: SessionProcess,
    harvest: "captured" | "absent" | "unknown",
  ) => Effect.Effect<void>;
  readonly harnessStateFor: (session: Session) => Effect.Effect<
    | LocatedHarnessState
    | {
        stateDir: string;
        manifest: {
          readonly harness: string;
          readonly providerSessionId: string | null;
          readonly capturedAt: string;
        };
      },
    | ProjectNotFoundError
    | HarnessStateIOError
    | HarnessStateNotFoundError
    | HarnessStateInvalidError
    | HarnessStateCommandError
  >;
}

/**
 * Harvests of an agent's harness state from the worktree's captures, one per agent at a time, and
 * the session's harness state as one latest view, and whether a session left a conversation behind.
 */
export class CaptureHarvests extends Context.Service<CaptureHarvests, CaptureHarvestsShape>()(
  "@mend/sessions/engine/executors/CaptureHarvests",
) {
  static readonly make: Effect.Effect<
    CaptureHarvestsShape,
    never,
    | SessionPrincipals
    | SessionScopeRegistry
    | CapturedHomes
    | SessionLaunchRecordsRepo
    | SessionLifecycleRepo
    | SessionsRepo
    | ProjectRepositories
    | SessionProcessObservationsRepo
    | SessionProcessesRepo
  > = Effect.gen(function* () {
    // Capture the layer's clock for synchronous protocol callbacks as well as engine effects.
    // Epoch milliseconds remain comparable with persisted records and platform timestamps.
    const clock = yield* Clock.Clock;
    // Each session's live state, locks and background fibers in this process.
    const sessionScopes = yield* SessionScopeRegistry;
    const sessionLaunchRecords = yield* SessionLaunchRecordsRepo;
    const sessions = yield* SessionsRepo;
    const sessionLifecycle = yield* SessionLifecycleRepo;
    const sessionProcessObservations = yield* SessionProcessObservationsRepo;
    const processes = yield* SessionProcessesRepo;
    const projectRepositories = yield* ProjectRepositories;
    const { capture } = yield* SessionPrincipals;
    const {
      capturedHomeOf,
      opencodeConversationFor,
      commitConversationState,
      capturedTranscriptIn,
      inOneReadPass,
    } = yield* CapturedHomes;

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
      const repository = yield* projectRepositories.firstOf(session.projectId);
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
            processStatePathOf(repository.storePath, session.id, agent.id),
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
        const located = yield* commitConversationState(
          session,
          repository,
          agent,
          providerSessionId,
        );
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
      const stateDir = processStatePathOf(repository.storePath, session.id, agent.id);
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
        if (endCursor !== null)
          yield* sessionLaunchRecords.setNativeIngestCursor(session.id, endCursor);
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
        yield* sessionProcessObservations.setProviderSessionId(agent.id, providerSessionId);
        yield* sessionLaunchRecords.setProviderSessionId(session.id, providerSessionId);
      }
      yield* Effect.logInfo("session engine: harness state observed at capture").pipe(
        Effect.annotateLogs({ sessionId: session.id, captureN: head.n, seq: String(head.seq) }),
      );
      return { stateDir, manifest: stateManifest } satisfies LocatedHarnessState;
    });

    const harvestFromHarnessHome = Effect.fnUntraced(function* (session: Session) {
      const harness = session.harness;
      if (HARNESS_STATE[harness] === undefined) return null;
      const repository = yield* projectRepositories.firstOf(session.projectId);
      const agents = agentProcessesOf(yield* processes.listForSession(session.id));
      const agent = agents.findLast((candidate) => candidate.harness === harness) ?? null;
      if (agent === null) return null;
      if (capture !== null) return yield* inOneReadPass(harvestFromCapture(session, agent));
      const harnessHome = harnessHomePathOf(repository.storePath, session.id);
      if (HARNESS_STATE[harness]?.liveTranscript === null) {
        // No transcript file (opencode): the database in the durable home holds the
        // conversations; the one this process held is read out of it by id.
        const listed = yield* readOpencodeHome(harnessHome);
        if (listed === null) return null;
        const providerSessionId = yield* opencodeConversationFor(session, agent, listed);
        if (providerSessionId === null) return null;
        return yield* commitConversationState(session, repository, agent, providerSessionId);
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
      const stateDir = processStatePathOf(repository.storePath, session.id, agent.id);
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
        yield* sessionProcessObservations.setProviderSessionId(agent.id, live.providerSessionId);
        yield* sessionLaunchRecords.setProviderSessionId(session.id, live.providerSessionId);
      }
      return { stateDir, manifest } satisfies LocatedHarnessState;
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
          yield* sessionLifecycle.setHasTranscript(session.id, true);
          return;
        }
        if (capture !== null) {
          // A clean head read can prove absence. A failed head read is unknown and must remain
          // nullable so the dashboard does not hide a session whose transcript may still exist.
          if (harvest === "absent") yield* sessionLifecycle.setHasTranscript(session.id, false);
          return;
        }
        const repository = yield* projectRepositories.firstOf(session.projectId);
        const live = yield* hasLiveConversation(
          harnessHomePathOf(repository.storePath, session.id),
          harness,
        );
        yield* sessionLifecycle.setHasTranscript(session.id, live);
      }).pipe(
        Effect.catch((error) =>
          Effect.logWarning("session engine: transcript classification failed").pipe(
            Effect.annotateLogs({ sessionId: agentProcess.sessionId, error: String(error) }),
          ),
        ),
      );

    /**
     * The session's harness state as one "latest" view over per-process captures: the newest
     * agent process with a committed manifest, else the pre-2026-08-21 session-root capture.
     */
    const harnessStateFor = Effect.fnUntraced(function* (session: Session) {
      const repository = yield* projectRepositories.firstOf(session.projectId);
      const agents = agentProcessesOf(yield* processes.listForSession(session.id));
      const processDirs = agents
        .toReversed()
        .map((agent) => processStatePathOf(repository.storePath, session.id, agent.id));
      return yield* locateHarnessState(
        sessionStatePathOf(repository.storePath, session.id),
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

    return CaptureHarvests.of({
      harvestFromCapture,
      harvestFromHarnessHome,
      classifyTranscript,
      harnessStateFor,
    });
  });
  static readonly layerNoDeps: Layer.Layer<
    CaptureHarvests,
    never,
    | SessionPrincipals
    | SessionScopeRegistry
    | CapturedHomes
    | SessionLaunchRecordsRepo
    | SessionLifecycleRepo
    | SessionsRepo
    | ProjectRepositories
    | SessionProcessObservationsRepo
    | SessionProcessesRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    CaptureHarvests,
    never,
    | WorktreesRepo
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
    | OrganizationMembersRepo
    | ExecutorRetirementsRepo
    | HarnessLayoutsRepo
    | SharedConversationsRepo
    | LinuxIdentitiesRepo
    | AgentMemoryHomesRepo
    | SessionHistoryRepo
    | CaptureRetentionRepo
    | SessionLaunchRecordsRepo
    | SessionLifecycleRepo
    | SessionListsRepo
    | SessionExecutorEvidenceRepo
    | SessionExecutorsRepo
    | SessionCaptureDrainsRepo
    | SessionsRepo
    | ProjectRepositories
    | SessionProcessObservationsRepo
    | SessionProcessesRepo
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(
      Layer.provide(Layer.mergeAll(SessionPrincipals.layer, CapturedHomes.layer)),
    ),
  );
}
