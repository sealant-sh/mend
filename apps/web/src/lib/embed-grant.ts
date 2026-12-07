import { createContext, useContext } from "react";

import { LINK_GLOBAL } from "./embed-mode.ts";

/**
 * The session page another tool frames (docs/adr/0031): its messages, its link and what its views
 * read. The embed page and the change views load this; every page carries only `embed-mode.ts`.
 */

/** The only two messages the page sends its parent, each to the frame origin alone. */
export const EMBED_READY_MESSAGE = "mend:embed-ready";
export const EMBED_EXPIRED_MESSAGE = "mend:embed-expired";
export type EmbedMessage = typeof EMBED_READY_MESSAGE | typeof EMBED_EXPIRED_MESSAGE;

/** The link's secret, once: the head script's copy is gone after the first call. */
export const takeEmbedLink = (scope: object = window): string | null => {
  const value: unknown = Reflect.get(scope, LINK_GLOBAL);
  Reflect.deleteProperty(scope, LINK_GLOBAL);
  return typeof value === "string" && value !== "" ? value : null;
};

// The grant's holder lives in `embed-mode.ts`, beside the check the tRPC client reads on every
// page; the page imports it from there or through here.
export {
  EmbedEndedError,
  embedAuthorization,
  embedEnded,
  embedFetch,
  embedGrantHeld,
  endEmbedGrant,
  holdEmbedGrant,
  subscribeEmbedEnd,
  withEmbedGrant,
} from "./embed-mode.ts";

/** What the embed page's views need to behave as a guest in another tool's frame. */
export interface EmbedView {
  /** Mend's own origin: where "Open in Mend" and the actions that stay in Mend go. */
  readonly appOrigin: string;
  readonly sessionId: string;
}

export const EmbedContext = createContext<EmbedView | null>(null);

/** The embed page's facts inside it; null everywhere else in the app. */
export const useEmbed = (): EmbedView | null => useContext(EmbedContext);
