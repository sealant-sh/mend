import { createHash } from "node:crypto";

import type {
  OrganizationSettingsRepo,
  HotWorkspacesRepo,
  SessionProcessObservationsRepo,
  OrganizationMembersRepo,
  ExecutorRetirementsRepo,
  SharedConversationsRepo,
  LinuxIdentitiesRepo,
  CaptureRetentionRepo,
  SessionLifecycleRepo,
  SessionsRepo,
  SessionLaunchRecordsRepo,
  SessionCaptureDrainsRepo,
  SessionExecutorEvidenceRepo,
} from "@mend/db";
import {
  WorktreesRepo,
  agentMemoryDigest,
  SessionListsRepo,
  SessionExecutorsRepo,
  SessionChannelTokensRepo,
  UserGitAuthorRepo,
  SessionProcessesRepo,
  type HarnessLayoutsRepo,
  UserAgentLoginsRepo,
  ProjectRepositories,
  ProjectsRepo,
  type SessionHistoryRepo,
  AgentMemoryRepo,
  AgentMemoryHomesRepo,
} from "@mend/db";
import type { AgentMemoryReadBack } from "@mend/db";
import type { AgentMemoryHome } from "@mend/db";
import type { ProjectNotFoundError } from "@mend/db";
import { SessionId, SealantWorkspaceId, type ProjectId, WorktreeId } from "@mend/domain";
import {
  type Session,
  type SessionProcess,
  AGENT_MEMORY_ROOTS,
  agentMemoryMaxFileBytes,
  AGENT_MEMORY_FILES,
  sessionRootOf,
} from "@mend/domain/workbench";
import type { NetworkConfig } from "@mend/network";
import { PersonLayoutPlatform, type SealantPlatformServices } from "@mend/sealant";
import type { DeploymentConfig } from "@mend/store";
import {
  harnessHomePathOf,
  BlobStore,
  decodeManifest,
  listCaptureFiles,
  readCaptureFileBytes,
} from "@mend/store";
import type { CaptureReadError } from "@mend/store";
import type { CaptureSectionPendingError } from "@mend/store";
import { Effect, Option, Context, Layer } from "effect";

import {
  asMemoryFile,
  parseAgentMemoryDelivered,
  AGENT_MEMORY_DELIVERED,
  type AgentMemoryRead,
  withoutSkipped,
  mergeTextUnion,
  readAgentMemoryFromHome,
} from "../../agent-memory.ts";
import type { CaptureRuntime } from "../../capture-runtime.ts";
import { CaptureDrainPolicy } from "../../capture-runtime.ts";
import { codexDatabaseAsRead, codexDatabaseHolds } from "../../codex-memory.ts";
import { HarnessLayoutConfig } from "../../harness-layout-steps.ts";
import {
  SHARED_PLACE,
  type ConversationPlace,
  relativeTo,
  underPlace,
} from "../../person-readers.ts";
import type { ResourceRuntime } from "../../resources/runtime.ts";
import { SessionRepository } from "../../session-repository.ts";
import { AgentMemoryMarks } from "../capture/agent-memory-marks.ts";
import { neverShared } from "../executors.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { SessionPrincipals } from "../principals.ts";
import { SessionScopeRegistry } from "../session-scope-registry.ts";
import { SessionWords } from "../session-words.ts";
import { CapturedHomes } from "./captured-homes.ts";
import { ExecutorLayouts } from "./layouts.ts";

/** What AgentMemoryReads offers the rest of the engine. */
export interface AgentMemoryReadsShape {
  readonly agentMemoryFromCapture: (
    session: Session,
    place?: ConversationPlace,
  ) => Effect.Effect<
    {
      delivered: { [k: string]: string };
      files: {
        readonly path: string;
        readonly encoding: "utf8" | "base64";
        readonly contents: string;
      }[];
      skipped: string[];
    } | null,
    CaptureReadError | CaptureSectionPendingError
  >;
  readonly agentMemoryFromManifest: (
    manifest: {
      readonly parent: string | null;
      readonly epoch: number;
      readonly worktree_id: string;
      readonly n: number;
      readonly seq: number;
      readonly kind: "checkpoint" | "auto" | "turn" | "suspend" | "final";
      readonly created_at: string;
      readonly sections: {
        readonly git: {
          readonly head: string;
          readonly packs: readonly string[];
          readonly refs: { readonly [x: string]: string };
          readonly fsck: "failed" | "verified" | "unverified";
          readonly symrefs?: { readonly [x: string]: string };
          readonly worktree_tree?: string;
          readonly index_tree?: string;
          readonly raw_tree?: string;
          readonly object_format?: string;
          readonly ref_format?: string;
        };
        readonly workspace: {
          readonly packs: readonly string[];
          readonly root: string;
          readonly worktree_meta?: {
            readonly format: number;
            readonly size: number;
            readonly sha256: string;
            readonly chunks: readonly string[];
            readonly packs: readonly string[];
          };
          readonly format?: 1 | 2;
          readonly root_links?: { readonly [x: string]: string };
          readonly dir_packs?: readonly string[];
        };
        readonly bulk:
          | "pending"
          | {
              readonly packs: readonly string[];
              readonly root: string;
              readonly platform: string;
              readonly format?: 1 | 2;
              readonly dir_packs?: readonly string[];
            };
        readonly other_bulk?: {
          readonly [x: string]: {
            readonly packs: readonly string[];
            readonly root: string;
            readonly platform: string;
            readonly format?: 1 | 2;
            readonly dir_packs?: readonly string[];
          };
        };
      };
      readonly checkpoint?: {
        readonly ordinal: number;
        readonly sha: string;
        readonly ref: string;
      };
      readonly final_seal?: {
        readonly complete: boolean;
        readonly epoch: number;
        readonly executor: string;
        readonly boot_id?: string;
        readonly boot_generation?: number;
        readonly observation?: number;
      };
    },
    place: ConversationPlace,
  ) => Effect.Effect<
    {
      delivered: { [k: string]: string };
      files: {
        readonly path: string;
        readonly encoding: "utf8" | "base64";
        readonly contents: string;
      }[];
      skipped: string[];
    } | null,
    CaptureReadError | CaptureSectionPendingError
  >;
  readonly latestExecutorOf: (
    worktreeId: WorktreeId,
    excludedWorkspace: string | null,
  ) => Effect.Effect<{ userId: string | null; sessionId: SessionId } | null>;
  readonly creditAgentMemory: (
    userId: string,
    sessionId: string,
    projectId: ProjectId,
    read: AgentMemoryRead,
  ) => Effect.Effect<AgentMemoryReadBack | null>;
  readonly recordedHomeOf: (
    worktreeId: WorktreeId,
  ) => Effect.Effect<{ settled: AgentMemoryHome | null; pendingWorkspaceId: string | null } | null>;
  readonly liveHomeOwnerOf: (
    session: Session,
    workspaceId: SealantWorkspaceId,
  ) => Effect.Effect<string | null>;
  readonly readBackAgentMemory: (
    session: Session,
    agent?: SessionProcess,
  ) => Effect.Effect<
    AgentMemoryReadBack | null | undefined,
    ProjectNotFoundError | CaptureReadError | CaptureSectionPendingError
  >;
}

/**
 * An agent's memory in the worktree's captures (docs/adr/0009): whose home holds it, what was
 * delivered there, and the read back into its owner's memory when the agent ends.
 */
export class AgentMemoryReads extends Context.Service<AgentMemoryReads, AgentMemoryReadsShape>()(
  "@mend/sessions/engine/executors/AgentMemoryReads",
) {
  static readonly make: Effect.Effect<
    AgentMemoryReadsShape,
    never,
    | AgentMemoryMarks
    | SessionPrincipals
    | SessionWords
    | CapturedHomes
    | ExecutorLayouts
    | AgentMemoryHomesRepo
    | AgentMemoryRepo
    | SessionExecutorsRepo
    | SessionListsRepo
    | ProjectsRepo
    | ProjectRepositories
    | SessionProcessesRepo
    | WorktreesRepo
  > = Effect.gen(function* () {
    const worktrees = yield* WorktreesRepo;
    const sessionLists = yield* SessionListsRepo;
    const sessionExecutors = yield* SessionExecutorsRepo;
    const agentMemory = yield* AgentMemoryRepo;
    const agentMemoryHomes = yield* AgentMemoryHomesRepo;
    const processes = yield* SessionProcessesRepo;
    const projects = yield* ProjectsRepo;
    const projectRepositories = yield* ProjectRepositories;
    const { capture } = yield* SessionPrincipals;
    const { launchLoginOfWorkspace } = yield* SessionWords;
    const { lastCredited } = yield* AgentMemoryMarks;
    const { conversationPlaceFor } = yield* ExecutorLayouts;
    const { inOneReadPass } = yield* CapturedHomes;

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
      const head = (yield* capture.chains.headOf(sessionRootOf(session)))?.head ?? null;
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
      for (const member of yield* sessionLists.listForWorktree(session.worktreeId)) {
        const launch = yield* sessionExecutors.executorLaunchOf(member.id);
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
      for (const member of yield* sessionLists.listForWorktree(worktreeId)) {
        const launch = yield* sessionExecutors.executorLaunchOf(member.id);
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
      const fingerprint = createHash("sha256")
        .update(
          JSON.stringify([
            read.files.map((file) => [file.path, agentMemoryDigest(file)]),
            read.delivered,
            read.skipped,
          ]),
        )
        .digest("hex");
      if (lastCredited.isLast(key, fingerprint)) {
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
      lastCredited.note(key, fingerprint);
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
      const homes = yield* agentMemoryHomes.homeOf(worktreeId);
      if (homes === null) return null;
      const pending = homes.pending;
      if (pending !== null && capture !== null) {
        // Saved: a capture of that executor's epoch, taken after its hand-over's move, is on the
        // worktree's chain, which every later executor restores. Mend's own checkpoints
        // register under epochs of their own. With several repositories the home is in the
        // captures of the folder that holds them.
        const rootId = yield* worktrees.checkoutsOf(worktreeId).pipe(
          Effect.map((of) => of.rootId),
          Effect.catchTag("WorktreeNotFoundError", () => Effect.succeed(null)),
        );
        const chain = yield* capture.chains.listChain(rootId ?? worktreeId);
        if (
          pending.n !== null &&
          chain.some((row) => row.epoch === pending.epoch && row.n >= (pending.n ?? 0))
        ) {
          yield* agentMemoryHomes.settleHome(worktreeId, pending.epoch);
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
      const homes = yield* agentMemoryHomes.homeOf(session.worktreeId);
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
      const repository = yield* projectRepositories.ofProject(project);
      if (capture === null) {
        const read = yield* readAgentMemoryFromHome(
          harnessHomePathOf(repository.storePath, session.id),
        );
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

    return AgentMemoryReads.of({
      agentMemoryFromCapture,
      agentMemoryFromManifest,
      latestExecutorOf,
      creditAgentMemory,
      recordedHomeOf,
      liveHomeOwnerOf,
      readBackAgentMemory,
    });
  });
  static readonly layerNoDeps: Layer.Layer<
    AgentMemoryReads,
    never,
    | AgentMemoryMarks
    | SessionPrincipals
    | SessionWords
    | CapturedHomes
    | ExecutorLayouts
    | AgentMemoryHomesRepo
    | AgentMemoryRepo
    | SessionExecutorsRepo
    | SessionListsRepo
    | ProjectsRepo
    | ProjectRepositories
    | SessionProcessesRepo
    | WorktreesRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    AgentMemoryReads,
    never,
    | WorktreesRepo
    | SessionScopeRegistry
    | DeploymentConfig
    | OrganizationSettingsRepo
    | CaptureRuntime
    | NetworkConfig
    | SealantPlatformServices
    | ResourceRuntime
    | CaptureDrainPolicy
    | HotWorkspacesRepo
    | SessionRepository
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
    | AgentMemoryRepo
    | SessionHistoryRepo
    | CaptureRetentionRepo
    | SessionLifecycleRepo
    | SessionsRepo
    | SessionExecutorsRepo
    | SessionListsRepo
    | SessionLaunchRecordsRepo
    | SessionCaptureDrainsRepo
    | SessionExecutorEvidenceRepo
    | ProjectsRepo
    | ProjectRepositories
    | SessionProcessesRepo
    | SessionProcessObservationsRepo
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(
      Layer.provide(
        Layer.mergeAll(
          AgentMemoryMarks.layer,
          SessionPrincipals.layer,
          SessionWords.layer,
          CapturedHomes.layer,
          ExecutorLayouts.layer,
        ),
      ),
    ),
  );
}
