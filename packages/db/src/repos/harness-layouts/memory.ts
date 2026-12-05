import { WorktreeId } from "@mend/domain";
import { LINUX_UID_FIRST, LinuxIdentity } from "@mend/domain/workbench";
import { Clock, DateTime, Effect, Layer } from "effect";

import {
  CONVERSATION_TAKE_STALE_MS,
  type ConversationHolder,
  type ExecutorLayoutRecord,
  type ExecutorRetirementRecord,
  type ImageLayoutCapabilityRecord,
  linuxLoginNameOf,
  type PreReleaseMigrationRecord,
  type SharedConversationRecord,
  type WorktreeLayoutRecord,
  type WorktreeSessionOwners,
} from "../harness-layouts.ts";
import { ExecutorRetirementsRepo } from "./executor-retirements.ts";
import { HarnessLayoutsRepo } from "./harness-layouts.ts";
import { LinuxIdentitiesRepo } from "./linux-identities.ts";
import { SharedConversationsRepo } from "./shared-conversations.ts";

/** The in-memory repo's rows, for a test to seed and read. */
export interface HarnessLayoutsMemoryState {
  readonly identities: Map<string, LinuxIdentity>;
  readonly worktrees: Map<string, WorktreeLayoutRecord>;
  readonly launches: Map<string, ExecutorLayoutRecord>;
  readonly capabilities: Map<string, ImageLayoutCapabilityRecord>;
  readonly sharedConversations: Map<string, SharedConversationRecord>;
  readonly conversationHolders: Map<string, ConversationHolder & { readonly takenAt: number }>;
  /** Processes the platform reported exited, as `session_processes.exited_at` would say. */
  readonly exitedProcesses: Set<string>;
  readonly migrations: Map<string, PreReleaseMigrationRecord>;
  readonly retirements: Map<string, ExecutorRetirementRecord>;
  readonly sessionOwners: Map<string, WorktreeSessionOwners>;
}

export const makeHarnessLayoutsMemoryState = (): HarnessLayoutsMemoryState => ({
  identities: new Map(),
  worktrees: new Map(),
  launches: new Map(),
  capabilities: new Map(),
  sharedConversations: new Map(),
  conversationHolders: new Map(),
  exitedProcesses: new Set(),
  migrations: new Map(),
  retirements: new Map(),
  sessionOwners: new Map(),
});

/** In-memory implementation with the same contract, for tests. */
export const harnessLayoutReposMemory = (
  state: HarnessLayoutsMemoryState = makeHarnessLayoutsMemoryState(),
): Layer.Layer<
  HarnessLayoutsRepo | LinuxIdentitiesRepo | SharedConversationsRepo | ExecutorRetirementsRepo
> =>
  Layer.mergeAll(
    Layer.succeed(LinuxIdentitiesRepo, {
      ensureIdentity: (accountId) =>
        Effect.sync(() => {
          const existing = state.identities.get(accountId);
          if (existing !== undefined) return existing;
          const taken = new Set([...state.identities.values()].map((identity) => identity.name));
          let attempt = 0;
          while (taken.has(linuxLoginNameOf(accountId, attempt))) attempt++;
          const uid =
            Math.max(LINUX_UID_FIRST - 1, ...[...state.identities.values()].map((i) => i.uid)) + 1;
          const identity = new LinuxIdentity({
            accountId,
            name: linuxLoginNameOf(accountId, attempt),
            uid,
          });
          state.identities.set(accountId, identity);
          return identity;
        }),
      identitiesOf: (accountIds) =>
        Effect.sync(() =>
          accountIds
            .flatMap((id) => {
              const identity = state.identities.get(id);
              return identity === undefined ? [] : [identity];
            })
            .toSorted((a, b) => a.uid - b.uid),
        ),
      identitiesNamed: (names) =>
        Effect.sync(() =>
          [...state.identities.values()]
            .filter((identity) => names.includes(identity.name))
            .toSorted((a, b) => a.uid - b.uid),
        ),
    }),
    Layer.succeed(HarnessLayoutsRepo, {
      worktreeLayout: (worktreeId) =>
        Effect.sync(() => state.worktrees.get(worktreeId) ?? { layout: null, requested: null }),
      requestLayout: (worktreeId, layout) =>
        Effect.sync(() => {
          const current = state.worktrees.get(worktreeId) ?? { layout: null, requested: null };
          state.worktrees.set(worktreeId, { ...current, requested: layout });
        }),
      recordLaunch: (record) =>
        Effect.sync(() => {
          const existing = state.launches.get(record.launchId);
          if (existing !== undefined && existing.confirmed) return;
          state.launches.set(record.launchId, record);
          if (record.layout === "person" && record.confirmed) {
            const current = state.worktrees.get(record.worktreeId) ?? {
              layout: null,
              requested: null,
            };
            state.worktrees.set(record.worktreeId, { ...current, layout: "person" });
          }
        }),
      confirmPerson: (launchId, worktreeId) =>
        Effect.sync(() => {
          const launch = state.launches.get(launchId);
          if (launch !== undefined && launch.layout === "person") {
            state.launches.set(launchId, { ...launch, confirmed: true });
          }
          const current = state.worktrees.get(worktreeId) ?? { layout: null, requested: null };
          state.worktrees.set(worktreeId, { ...current, layout: "person" });
        }),
      recordFallback: (launchId, reason) =>
        Effect.sync(() => {
          const launch = state.launches.get(launchId);
          if (launch === undefined || launch.confirmed) return;
          state.launches.set(launchId, {
            ...launch,
            layout: "shared",
            source: "fallback",
            reason,
            confirmed: true,
          });
        }),
      confirm: (launchId) =>
        Effect.sync(() => {
          const launch = state.launches.get(launchId);
          if (launch !== undefined && launch.layout === "shared") {
            state.launches.set(launchId, { ...launch, confirmed: true });
          }
        }),
      launchLayout: (launchId) => Effect.sync(() => state.launches.get(launchId) ?? null),
      anyRecorded: () =>
        Effect.sync(
          () =>
            [...state.launches.values()].some((launch) => launch.layout === "person") ||
            [...state.worktrees.values()].some(
              (worktree) => worktree.layout !== null || worktree.requested !== null,
            ),
        ),
      capabilityOf: (imageKey, runtime) =>
        Effect.sync(() => state.capabilities.get(`${imageKey}\u0000${runtime}`) ?? null),
      recordCapability: (record) =>
        Effect.map(DateTime.nowAsDate, (observedAt) => {
          const key = `${record.imageKey}\u0000${record.runtime}`;
          const current = state.capabilities.get(key);
          if (!record.confirmed && current !== undefined) {
            const replaces =
              record.replacing === "unconfirmed"
                ? !current.confirmed
                : record.replacing !== undefined &&
                  !current.person &&
                  JSON.stringify(current.missing) === JSON.stringify(record.replacing);
            if (!replaces) return;
          }
          const { replacing: _replacing, ...kept } = record;
          state.capabilities.set(key, { ...kept, observedAt });
        }),
      preReleaseMigrationOf: (worktreeId) =>
        Effect.sync(() => state.migrations.get(worktreeId) ?? null),
      recordPreReleaseMigration: (record) =>
        Effect.sync(() => {
          state.migrations.set(record.worktreeId, record);
        }),
      worktreesAwaitingMigration: () =>
        Effect.sync(() =>
          [...state.worktrees.entries()]
            .filter(
              ([id, worktree]) =>
                worktree.layout === "person" && state.migrations.get(id)?.final !== true,
            )
            .map(([id]) => WorktreeId.make(id)),
        ),
      sessionOwnersOf: (worktreeId) =>
        Effect.sync(() => state.sessionOwners.get(worktreeId) ?? { owners: [], complete: false }),
    }),
    Layer.succeed(SharedConversationsRepo, {
      markConversationShared: (sessionId, owner) =>
        Effect.map(DateTime.nowAsDate, (movedAt) => {
          if (!state.sharedConversations.has(sessionId)) {
            state.sharedConversations.set(sessionId, { owner, movedAt });
          }
        }),
      sharedConversationOf: (sessionId) =>
        Effect.sync(() => state.sharedConversations.get(sessionId) ?? null),
      takeConversation: (sessionId, launchId, replacing = null) =>
        Effect.map(Clock.currentTimeMillis, (now) => {
          const held = state.conversationHolders.get(sessionId);
          const free =
            held === undefined ||
            held.launchId === null ||
            (held.processId === null && now - held.takenAt > CONVERSATION_TAKE_STALE_MS) ||
            (held.processId !== null && state.exitedProcesses.has(held.processId)) ||
            (replacing !== null && held.processId === replacing);
          if (!free) {
            return { taken: false, launchId: held.launchId, processId: held.processId } as const;
          }
          const fence = (held?.fence ?? 0) + 1;
          state.conversationHolders.set(sessionId, {
            launchId,
            processId: null,
            fence,
            takenAt: now,
          });
          return { taken: true, fence } as const;
        }),
      bindConversation: (sessionId, fence, processId) =>
        Effect.sync(() => {
          const held = state.conversationHolders.get(sessionId);
          if (held === undefined || held.fence !== fence || held.launchId === null) return false;
          state.conversationHolders.set(sessionId, { ...held, processId });
          return true;
        }),
      releaseConversation: (sessionId, by) =>
        Effect.sync(() => {
          const held = state.conversationHolders.get(sessionId);
          if (held === undefined) return;
          const matches =
            "processId" in by
              ? held.processId === by.processId
              : held.fence === by.fence && held.processId === null;
          if (matches) {
            state.conversationHolders.set(sessionId, { ...held, launchId: null, processId: null });
          }
        }),
      conversationHolder: (sessionId) =>
        Effect.sync(() => {
          const held = state.conversationHolders.get(sessionId);
          return held === undefined
            ? null
            : { launchId: held.launchId, processId: held.processId, fence: held.fence };
        }),
    }),
    Layer.succeed(ExecutorRetirementsRepo, {
      retirementOf: (workspaceId) => Effect.sync(() => state.retirements.get(workspaceId) ?? null),
      listRetirements: () => Effect.sync(() => [...state.retirements.values()]),
      markRetirement: (record) =>
        Effect.map(DateTime.nowAsDate, (updatedAt) => {
          const existing = state.retirements.get(record.workspaceId);
          const next: ExecutorRetirementRecord =
            existing?.state === "retiring"
              ? existing
              : { ...record, state: "marked", restart: [], updatedAt };
          state.retirements.set(record.workspaceId, next);
          return next;
        }),
      beginRetiring: (workspaceId) =>
        Effect.map(DateTime.nowAsDate, (updatedAt) => {
          const existing = state.retirements.get(workspaceId);
          if (existing === undefined || existing.state !== "marked") return false;
          state.retirements.set(workspaceId, { ...existing, state: "retiring", updatedAt });
          return true;
        }),
      unmarkRetiring: (workspaceId, found) =>
        Effect.map(DateTime.nowAsDate, (updatedAt) => {
          const existing = state.retirements.get(workspaceId);
          if (existing === undefined) return;
          state.retirements.set(workspaceId, {
            ...existing,
            state: "marked",
            stops: found.stops,
            reason: found.reason,
            checkedAt: found.checkedAt,
            restart: [],
            updatedAt,
          });
        }),
      noteRetiring: (workspaceId, note) =>
        Effect.map(DateTime.nowAsDate, (updatedAt) => {
          const existing = state.retirements.get(workspaceId);
          if (existing === undefined || existing.state !== "retiring") return;
          state.retirements.set(workspaceId, {
            ...existing,
            reason: note.reason ?? existing.reason,
            restart: note.restart ?? existing.restart,
            updatedAt,
          });
        }),
      clearRetirement: (workspaceId) =>
        Effect.sync(() => {
          state.retirements.delete(workspaceId);
        }),
    }),
  );
