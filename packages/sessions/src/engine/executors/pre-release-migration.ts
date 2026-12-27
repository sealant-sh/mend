import type {
  OrganizationSettingsRepo,
  HotWorkspacesRepo,
  SessionProcessObservationsRepo,
  ExecutorRetirementsRepo,
  SharedConversationsRepo,
  LinuxIdentitiesRepo,
  AgentMemoryHomesRepo,
  CaptureRetentionRepo,
  SessionLifecycleRepo,
  SessionLaunchRecordsRepo,
  SessionExecutorEvidenceRepo,
  SessionCaptureDrainsRepo,
  SessionsRepo,
  ProjectRepositories,
} from "@mend/db";
import {
  agentMemoryDigest,
  type PreReleaseMigrationRecord,
  SessionListsRepo,
  SessionExecutorsRepo,
  SessionChannelTokensRepo,
  UserGitAuthorRepo,
  SessionProcessesRepo,
  HarnessLayoutsRepo,
  OrganizationMembersRepo,
  UserAgentLoginsRepo,
  WorktreesRepo,
  ProjectsRepo,
  type SessionHistoryRepo,
  AgentMemoryRepo,
} from "@mend/db";
import { WorktreeId } from "@mend/domain";
import { type Session } from "@mend/domain/workbench";
import type { NetworkConfig } from "@mend/network";
import {
  forkSealantBackground,
  PersonLayoutPlatform,
  type SealantPlatformServices,
} from "@mend/sealant";
import type { DeploymentConfig } from "@mend/store";
import { BlobStore, decodeManifest, listCaptureFiles } from "@mend/store";
import { catchUnlessInterrupted, quietWhenIdle } from "@mend/telemetry";
import { Effect, Cause, Option, Context, Layer, Scope } from "effect";

import { mergeTextUnion } from "../../agent-memory.ts";
import type { CaptureRuntime } from "../../capture-runtime.ts";
import { CaptureDrainPolicy } from "../../capture-runtime.ts";
import { codexDatabaseHolds } from "../../codex-memory.ts";
import { HarnessLayoutConfig } from "../../harness-layout-steps.ts";
import { PEOPLE_DIR } from "../../harness-layout.ts";
import { SHARED_PLACE, CAPTURED_HARNESS } from "../../person-readers.ts";
import {
  memoryCreditorOf,
  memoryToCredit,
  migrationSessionIdOf,
  opencodeFromSharedHomeOf,
} from "../../pre-release.ts";
import type { ResourceRuntime } from "../../resources/runtime.ts";
import { SessionRepository } from "../../session-repository.ts";
import { PreReleaseMigrationError } from "../errors.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { SessionPrincipals } from "../principals.ts";
import { SessionScopeRegistry } from "../session-scope-registry.ts";
import { AgentMemoryReads } from "./agent-memory-reads.ts";
import { CapturedHomes } from "./captured-homes.ts";

/** What PreReleaseMigration offers the rest of the engine. */
export interface PreReleaseMigrationShape {
  readonly migratePreReleaseMemory: (
    worktreeId: WorktreeId,
  ) => Effect.Effect<PreReleaseMigrationRecord | null, PreReleaseMigrationError>;
  readonly forkMigration: (worktreeId: WorktreeId) => Effect.Effect<void>;
  readonly opencodeFromSharedHome: (
    session: Session,
    workspaceId: string,
    resumeId: string,
  ) => Effect.Effect<boolean>;
}

/**
 * Pre-release executors and the migration of their shared homes (docs/adr/0016, decision 14).
 */
export class PreReleaseMigration extends Context.Service<
  PreReleaseMigration,
  PreReleaseMigrationShape
>()("@mend/sessions/engine/executors/PreReleaseMigration") {
  static readonly make: Effect.Effect<
    PreReleaseMigrationShape,
    never,
    | SessionPrincipals
    | Scope.Scope
    | WorktreesRepo
    | CapturedHomes
    | AgentMemoryReads
    | OrganizationMembersRepo
    | HarnessLayoutsRepo
    | AgentMemoryRepo
    | SessionExecutorsRepo
    | SessionListsRepo
    | ProjectsRepo
    | SessionProcessesRepo
  > = Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const sessionLists = yield* SessionListsRepo;
    const sessionExecutors = yield* SessionExecutorsRepo;
    const agentMemory = yield* AgentMemoryRepo;
    const processes = yield* SessionProcessesRepo;
    const projects = yield* ProjectsRepo;
    const worktreesRepo = yield* WorktreesRepo;
    const organizations = yield* OrganizationMembersRepo;
    // Per-person harness homes (docs/adr/0016), `MEND_HARNESS_LAYOUT=person` unless the operator
    // opts out: with `MEND_HARNESS_LAYOUT=shared` and no worktree recorded `person`, a launch
    // reads one row here and runs as before.
    const harnessLayouts = yield* HarnessLayoutsRepo;
    const { capture } = yield* SessionPrincipals;
    const { inOneReadPass } = yield* CapturedHomes;
    const { agentMemoryFromManifest, recordedHomeOf } = yield* AgentMemoryReads;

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
    const sharedHomeCaptureOf = Effect.fnUntraced(function* (
      worktreeId: WorktreeId,
      final: boolean,
    ) {
      if (capture === null) return null;
      const blobs = capture.blobs;
      const chain = [...(yield* capture.chains.listChain(worktreeId))]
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
          (onlyMember !== null &&
            owners.length > 0 &&
            owners.every((owner) => owner === onlyMember));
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
      for (const member of yield* sessionLists.listForWorktree(worktreeId)) {
        const launch = yield* sessionExecutors.executorLaunchOf(member.id);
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
        catchUnlessInterrupted((cause) =>
          Effect.logWarning("session engine: the migration of a shared home did not run").pipe(
            Effect.annotateLogs({ worktreeId, cause: Cause.pretty(cause) }),
          ),
        ),
        quietWhenIdle,
        forkSealantBackground(scope),
        Effect.asVoid,
      );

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

    return PreReleaseMigration.of({
      migratePreReleaseMemory,
      forkMigration,
      opencodeFromSharedHome,
    });
  });
  static readonly layerNoDeps: Layer.Layer<
    PreReleaseMigration,
    never,
    | SessionPrincipals
    | WorktreesRepo
    | CapturedHomes
    | AgentMemoryReads
    | OrganizationMembersRepo
    | HarnessLayoutsRepo
    | AgentMemoryRepo
    | SessionExecutorsRepo
    | SessionListsRepo
    | ProjectsRepo
    | SessionProcessesRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    PreReleaseMigration,
    never,
    | SessionScopeRegistry
    | DeploymentConfig
    | OrganizationSettingsRepo
    | CaptureRuntime
    | NetworkConfig
    | WorktreesRepo
    | HotWorkspacesRepo
    | SessionRepository
    | SealantPlatformServices
    | CaptureDrainPolicy
    | SessionChannelTokensRepo
    | UserAgentLoginsRepo
    | UserGitAuthorRepo
    | PersonLayoutPlatform
    | HarnessLayoutConfig
    | ResourceRuntime
    | OrganizationMembersRepo
    | HarnessLayoutsRepo
    | ExecutorRetirementsRepo
    | SharedConversationsRepo
    | LinuxIdentitiesRepo
    | AgentMemoryRepo
    | AgentMemoryHomesRepo
    | SessionHistoryRepo
    | CaptureRetentionRepo
    | SessionLifecycleRepo
    | SessionExecutorsRepo
    | SessionListsRepo
    | SessionLaunchRecordsRepo
    | SessionExecutorEvidenceRepo
    | SessionCaptureDrainsRepo
    | SessionsRepo
    | ProjectsRepo
    | SessionProcessesRepo
    | SessionProcessObservationsRepo
    | ProjectRepositories
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(
      Layer.provide(
        Layer.mergeAll(SessionPrincipals.layer, CapturedHomes.layer, AgentMemoryReads.layer),
      ),
    ),
  );
}
