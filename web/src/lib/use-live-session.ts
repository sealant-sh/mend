import { useEffect, useMemo, useSyncExternalStore } from "react";

import { LiveSession, type SessionState } from "./live-session.ts";

/** Session `id`'s record, followed while the page shows it, and let go when it doesn't. */
export const useLiveSession = (id: string): SessionState => {
  const session = useMemo(() => new LiveSession(id), [id]);
  useEffect(() => {
    session.start();
    return () => session.stop();
  }, [session]);
  return useSyncExternalStore(session.subscribe, session.snapshot, session.snapshot);
};
