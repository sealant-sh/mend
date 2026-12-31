import { createContext, type ReactNode, useContext, useEffect, useState, useSyncExternalStore } from "react";

import { type InboxState, LiveInbox } from "#/lib/live-inbox.ts";

/** One live session list for the tab, started with the signed-in frame and ended with it. */
const InboxContext = createContext<LiveInbox | null>(null);

export function InboxProvider({ children }: { readonly children: ReactNode }) {
  const [inbox] = useState(() => new LiveInbox());
  useEffect(() => {
    inbox.start();
    const off = inbox.subscribe(() => {
      // The sign-in ended elsewhere (signed out, a new password, removed): say so on the sign-in page.
      if (inbox.snapshot().status === "signed-out") window.location.assign("/sign-in?reason=ended");
    });
    return () => {
      off();
      inbox.stop();
    };
  }, [inbox]);
  return <InboxContext.Provider value={inbox}>{children}</InboxContext.Provider>;
}

/** The tab's live session list. */
export const useLiveInbox = (): LiveInbox => {
  const inbox = useContext(InboxContext);
  if (inbox === null) throw new Error("useLiveInbox outside InboxProvider");
  return inbox;
};

/** The session list as it is now, drawn again as it changes. */
export const useInbox = (): InboxState => {
  const inbox = useLiveInbox();
  return useSyncExternalStore(inbox.subscribe, inbox.snapshot);
};
