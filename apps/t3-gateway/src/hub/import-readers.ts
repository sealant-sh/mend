import * as Effect from "effect/Effect";

import type { HubBase } from "./context.ts";
import type { HubState } from "./hub-state.ts";
import { isOpenTurn } from "./model.ts";
import type { Refresh } from "./refresh.ts";

/**
 * A snapshot, command or subscription owns its history until its scope closes, even
 * while it waits on Mend outside the lock. Only idle imports enter the cache budget.
 */
export const makeImportReaders = (h: HubBase & HubState & Refresh, limit: number) => {
  const {
    adoptedTurns,
    canDeferImport,
    cells,
    conversations,
    locked,
    nativeHistories,
    projects,
    watches,
  } = h;
  const readers = new Map<string, number>();
  const idle = new Map<string, number>();

  const disposable = (id: string) => {
    const watch = watches.get(id);
    if (
      readers.has(id) ||
      cells.active.has(id) ||
      adoptedTurns.has(id) ||
      (watch !== undefined && (watch.count > 0 || watch.following !== null))
    )
      return false;
    for (const entry of projects.values()) {
      if (!entry.annotations.has(id)) continue;
      const session = entry.sessions.find((row) => row.id === id);
      return (
        session !== undefined &&
        canDeferImport(entry, session) &&
        !conversations.get(id)?.turns.some(isOpenTurn)
      );
    }
    return false;
  };
  const evict = (id: string) => {
    watches.delete(id);
    conversations.delete(id);
    nativeHistories.delete(id);
  };
  const release = (id: string) => {
    const remaining = (readers.get(id) ?? 1) - 1;
    if (remaining > 0) {
      readers.set(id, remaining);
      return;
    }
    readers.delete(id);
    const conversation = conversations.get(id);
    if (conversation === undefined || !disposable(id)) return;
    // Both the conversation and the native view hold the input and turn metadata.
    const turnBytes = conversation.turns.reduce(
      (sum, turn) => sum + Buffer.byteLength(turn.input) + 1024,
      0,
    );
    const size = 2 * turnBytes + (watches.get(id)?.bytes ?? 0);
    // One import that can never fit need not displace every smaller one.
    if (size > limit) return evict(id);
    idle.set(id, size);
    let total = 0;
    for (const bytes of idle.values()) total += bytes;
    for (const [oldest, bytes] of idle) {
      if (total <= limit) break;
      idle.delete(oldest);
      total -= bytes;
      // A queue or launch may have arrived since the last reader left.
      if (disposable(oldest)) evict(oldest);
    }
  };
  return (id: string) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        idle.delete(id);
        readers.set(id, (readers.get(id) ?? 0) + 1);
      }),
      () => locked(Effect.sync(() => release(id))),
    );
};
