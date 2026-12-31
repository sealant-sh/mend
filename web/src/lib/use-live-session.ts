import { useEffect, useMemo, useSyncExternalStore } from "react";

import { LiveSession, type SessionState } from "./live-session.ts";

/** Session `id`'s record, followed while the page shows it, and let go when it doesn't; and a way to read its earlier turns. */
export const useLiveSession = (id: string): SessionState & { readonly loadEarlier: () => void } => {
  const session = useMemo(() => new LiveSession(id), [id]);
  useEffect(() => {
    session.start();
    return () => session.stop();
  }, [session]);
  const state = useSyncExternalStore(session.subscribe, session.snapshot, session.snapshot);
  return { ...state, loadEarlier: () => void session.loadEarlier() };
};
