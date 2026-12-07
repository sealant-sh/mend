import type { CaptureRow } from "@mend/db";
import type { WorktreeId } from "@mend/domain";
import { type Duration, Effect, Option } from "effect";

type RegisterListener = (row: CaptureRow) => void;

/**
 * The register events both listeners share (the checkpoint wait): `publish` wakes whoever
 * `awaitRegister` holds waiting on the row's worktree.
 */
export interface RegisterEvents {
  readonly publish: (row: CaptureRow) => void;
  readonly subscribe: (listener: (row: CaptureRow) => void) => () => void;
  readonly awaitRegister: (
    worktreeId: WorktreeId,
    accept: (row: CaptureRow) => boolean,
    timeout: Duration.Duration,
  ) => Effect.Effect<CaptureRow | null>;
}

export const makeRegisterEvents = (): RegisterEvents => {
  const listeners = new Map<string, Set<RegisterListener>>();
  const globalListeners = new Set<RegisterListener>();
  const publish = (row: CaptureRow): void => {
    for (const listener of Array.from(globalListeners)) listener(row);
    const set = listeners.get(row.worktreeId);
    if (set === undefined) return;
    // Snapshot first: a woken listener removes itself from the set while we iterate.
    const woken = Array.from(set);
    for (const listener of woken) listener(row);
  };
  const subscribe = (listener: RegisterListener): (() => void) => {
    globalListeners.add(listener);
    return () => {
      globalListeners.delete(listener);
    };
  };
  const awaitRegister = (
    worktreeId: WorktreeId,
    accept: (row: CaptureRow) => boolean,
    timeout: Duration.Duration,
  ) =>
    Effect.callback<CaptureRow>((resume) => {
      const set = listeners.get(worktreeId) ?? new Set<RegisterListener>();
      listeners.set(worktreeId, set);
      const listener: RegisterListener = (row) => {
        if (!accept(row)) return;
        set.delete(listener);
        resume(Effect.succeed(row));
      };
      set.add(listener);
      return Effect.sync(() => {
        set.delete(listener);
        if (set.size === 0) listeners.delete(worktreeId);
      });
    }).pipe(
      Effect.timeoutOption(timeout),
      Effect.map((found) => Option.getOrNull(found)),
    );
  return { publish, subscribe, awaitRegister };
};
