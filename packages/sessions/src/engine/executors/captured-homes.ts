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
  SessionExecutorEvidenceRepo,
  SessionExecutorsRepo,
  SessionCaptureDrainsRepo,
  SessionLifecycleRepo,
  SessionsRepo,
  WorktreesRepo,
} from "@mend/db";
import {
  SessionListsRepo,
  SessionLaunchRecordsRepo,
  SessionChannelTokensRepo,
  UserGitAuthorRepo,
  SessionProcessesRepo,
  SessionProcessObservationsRepo,
  type HarnessLayoutsRepo,
  UserAgentLoginsRepo,
  type SessionHistoryRepo,
  ProjectRepositories,
} from "@mend/db";
import type { CaptureRow } from "@mend/db";
import type { ProjectNotFoundError } from "@mend/db";
import {
  type Session,
  isAgentProcessKind,
  type SessionProcess,
  captureBehindReason,
  CAPTURE_HEALTH_UNREPORTED,
  sessionRootOf,
} from "@mend/domain/workbench";
import type { NetworkConfig } from "@mend/network";
import {
  PersonLayoutPlatform,
  type WorkspaceRef,
  type SealantPlatformServices,
} from "@mend/sealant";
import type { DeploymentConfig } from "@mend/store";
import {
  processStatePathOf,
  harnessHomePathOf,
  withCaptureReadPass,
  BlobStore,
  decodeManifest,
  listCaptureFiles,
  readCaptureFileBytes,
} from "@mend/store";
import type { CaptureManifest } from "@mend/store";
import type { DirEntry } from "@mend/store";
import { Effect, Clock, Context, Layer } from "effect";

import type { CaptureRuntime } from "../../capture-runtime.ts";
import { CaptureDrainPolicy } from "../../capture-runtime.ts";
import { HarnessLayoutConfig } from "../../harness-layout-steps.ts";
import {
  HARNESS_STATE,
  HarnessStateIOError,
  type HarnessStateManifest,
  type LocatedHarnessState,
  parseCarriedTranscripts,
  chooseTranscript,
} from "../../harness-state.ts";
import type { HarnessStateShape } from "../../harness-state.ts";
import {
  type OpencodeConversation,
  readOpencodeLaunchSnapshot,
  opencodeSpanOf,
  opencodeConversationOf,
  snapshotOpencodeHome,
} from "../../opencode-state.ts";
import {
  SHARED_PLACE,
  type ConversationPlace,
  personalPlaceOf,
  relativeTo,
} from "../../person-readers.ts";
import { SessionRepository } from "../../session-repository.ts";
import { CHECKPOINT_FLUSH_TIMEOUT } from "../capture.ts";
import { CaptureObservations } from "../capture/capture-observations.ts";
import { capturedOpencode } from "../executors.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { SessionPrincipals } from "../principals.ts";
import { SessionScopeRegistry } from "../session-scope-registry.ts";
import { ExecutorLayouts } from "./layouts.ts";

/** An agent's harness home as the worktree's head capture holds it (`capturedHomeOf`). */
export interface CapturedHome {
  readonly harness: string;
  readonly shape: HarnessStateShape;
  readonly head: CaptureRow;
  readonly manifest: CaptureManifest;
  readonly place: ConversationPlace;
  readonly files: ReadonlyArray<CapturedFile>;
}

/** One file of a captured home. */
export interface CapturedFile {
  readonly path: string;
  readonly entry: DirEntry;
}

/** The transcript `capturedTranscriptIn` chose: its file, and whether it was the known one. */
export interface CapturedTranscript {
  readonly file: CapturedFile;
  readonly byKnownId: boolean;
}

/** What CapturedHomes offers the rest of the engine. */
export interface CapturedHomesShape {
  readonly inOneReadPass: <A, E, R>(self: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  readonly opencodeConversationFor: (
    session: Session,
    agent: SessionProcess,
    listed: readonly OpencodeConversation[],
    place?: ConversationPlace,
  ) => Effect.Effect<string | null, ProjectNotFoundError>;
  readonly opencodeLaunchSnapshot: (
    session: Session,
    storePath: string,
    liveExecutor: WorkspaceRef | null,
    place?: ConversationPlace,
  ) => Effect.Effect<readonly string[] | null, Error>;
  readonly commitConversationState: (
    session: Session,
    project: { readonly storePath: string },
    agent: SessionProcess,
    providerSessionId: string,
  ) => Effect.Effect<
    {
      stateDir: string;
      manifest: {
        readonly harness: string;
        readonly providerSessionId: string | null;
        readonly capturedAt: string;
      };
    },
    HarnessStateIOError
  >;
  readonly capturedHomeOf: (
    session: Session,
    agent: SessionProcess,
    captureId?: string | null,
  ) => Effect.Effect<CapturedHome | null, HarnessStateIOError>;
  readonly capturedTranscriptIn: (
    session: Session,
    knownId: string | null,
    home: CapturedHome,
    pattern: RegExp,
    blobs: BlobStore["Service"],
  ) => Effect.Effect<CapturedTranscript | null>;
}

/**
 * Reading an agent's home out of the worktree's captures: one read pass, the conversation it held,
 * opencode's database, and the transcript a harvest commits.
 */
export class CapturedHomes extends Context.Service<CapturedHomes, CapturedHomesShape>()(
  "@mend/sessions/engine/executors/CapturedHomes",
) {
  static readonly make: Effect.Effect<
    CapturedHomesShape,
    never,
    | SessionPrincipals
    | CaptureObservations
    | ExecutorLayouts
    | SessionLaunchRecordsRepo
    | SessionListsRepo
    | ProjectRepositories
    | SessionProcessObservationsRepo
    | SessionProcessesRepo
  > = Effect.gen(function* () {
    // Capture the layer's clock for synchronous protocol callbacks as well as engine effects.
    // Epoch milliseconds remain comparable with persisted records and platform timestamps.
    const clock = yield* Clock.Clock;
    const sessionLists = yield* SessionListsRepo;
    const sessionLaunchRecords = yield* SessionLaunchRecordsRepo;
    const processes = yield* SessionProcessesRepo;
    const sessionProcessObservations = yield* SessionProcessObservationsRepo;
    const projectRepositories = yield* ProjectRepositories;
    const { capture } = yield* SessionPrincipals;
    const { observeCaptureFlush } = yield* CaptureObservations;
    const { conversationPlaceFor } = yield* ExecutorLayouts;

    /**
     * The provider session ids other sessions of the same person in the worktree are known to
     * hold: never this session's conversation, though they share the person's saved directory.
     */
    const conversationsOfOtherSessions = Effect.fnUntraced(function* (session: Session) {
      const others = (yield* sessionLists.listForWorktree(session.worktreeId)).filter(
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
      const repository = yield* projectRepositories.firstOf(session.projectId);
      // The processes that open the same database: in capture mode the harness home rides the
      // worktree's captures, so every session of the worktree, and in a person's saved
      // directory only that person's sessions there (docs/adr/0016); co-located, each session
      // has a home of its own (`harnessHomePathOf`), so only this session's.
      const sharing =
        capture === null
          ? [session]
          : (yield* sessionLists.listForWorktree(session.worktreeId)).filter(
              (member) => place.kind !== "person" || member.ownerUserId === place.person,
            );
      const rows = yield* processes.listForSessions(sharing.map((row) => row.id));
      const spanOf = (row: SessionProcess) =>
        readOpencodeLaunchSnapshot(
          processStatePathOf(repository.storePath, row.sessionId, row.id),
        ).pipe(Effect.map((atLaunch) => opencodeSpanOf(row, atLaunch)));
      const others = yield* Effect.forEach(
        rows.filter(
          (row) =>
            row.id !== agent.id && row.harness === "opencode" && isAgentProcessKind(row.kind),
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
      const head = (yield* capture.chains.headOf(sessionRootOf(session)))?.head ?? null;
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
      yield* sessionProcessObservations.setProviderSessionId(agent.id, providerSessionId);
      yield* sessionLaunchRecords.setProviderSessionId(session.id, providerSessionId);
      return { stateDir, manifest } satisfies LocatedHarnessState;
    });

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
          ? ((yield* capture.chains.headOf(sessionRootOf(session)))?.head ?? null)
          : yield* capture.chains.captureById(captureId);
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

    return CapturedHomes.of({
      inOneReadPass,
      opencodeConversationFor,
      opencodeLaunchSnapshot,
      commitConversationState,
      capturedHomeOf,
      capturedTranscriptIn,
    });
  });
  static readonly layerNoDeps: Layer.Layer<
    CapturedHomes,
    never,
    | SessionPrincipals
    | CaptureObservations
    | ExecutorLayouts
    | SessionLaunchRecordsRepo
    | SessionListsRepo
    | ProjectRepositories
    | SessionProcessObservationsRepo
    | SessionProcessesRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    CapturedHomes,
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
    | SessionListsRepo
    | SessionExecutorEvidenceRepo
    | SessionExecutorsRepo
    | SessionCaptureDrainsRepo
    | SessionLifecycleRepo
    | SessionsRepo
    | ProjectRepositories
    | SessionProcessObservationsRepo
    | SessionProcessesRepo
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(
      Layer.provide(
        Layer.mergeAll(SessionPrincipals.layer, CaptureObservations.layer, ExecutorLayouts.layer),
      ),
    ),
  );
}
