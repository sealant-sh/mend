/**
 * The Mend tab's views and how each answer moves between them. Pure, so the tab's decisions are
 * tested without bb's page.
 */
import type { EmbedAnswer, SessionAnswer } from "./contract.ts";
import { frameOriginOf, type OutsideReason, outsideReason } from "./frame.ts";

export type Trouble =
  | { readonly _tag: "MendMissing" }
  | { readonly _tag: "SignedOut" }
  | { readonly _tag: "Failed"; readonly message: string };

/**
 * The thread's session in Mend: its page, and the origin of the server the `mend` CLI is signed in
 * to. That origin is the only one the tab frames or hears messages from.
 */
export interface Target {
  readonly sessionUrl: string;
  readonly mendOrigin: string;
}

/** What the tab shows. */
export type View =
  | { readonly _tag: "Looking" }
  | { readonly _tag: "NoSession" }
  | { readonly _tag: "Trouble"; readonly trouble: Trouble }
  | { readonly _tag: "Outside"; readonly target: Target; readonly reason: OutsideReason }
  | { readonly _tag: "Opening"; readonly target: Target; readonly again: boolean }
  | {
      readonly _tag: "Shown";
      readonly target: Target;
      readonly url: string;
      readonly ready: boolean;
      readonly shownAt: number;
    }
  | { readonly _tag: "Ended"; readonly target: Target };

/** Shown when the session's own page is not on the server the CLI is signed in to. */
const WRONG_ORIGIN: Trouble = {
  _tag: "Failed",
  message: "The mend CLI named a session page off its own server, so it was not opened.",
};

/** The tab's next view once it knows the thread's session; `phoneApp` and `pageProtocol` from bb's page. */
export const viewOfSession = (
  answer: SessionAnswer,
  page: { readonly pageProtocol: string; readonly phoneApp: boolean },
): View => {
  switch (answer._tag) {
    case "Session": {
      // "Open in Mend" opens this page, so it must be an http(s) page on the CLI's server.
      if (frameOriginOf(answer.sessionUrl) !== answer.mendOrigin)
        return { _tag: "Trouble", trouble: WRONG_ORIGIN };
      const target = { sessionUrl: answer.sessionUrl, mendOrigin: answer.mendOrigin };
      const reason = outsideReason({ ...page, mendUrl: answer.sessionUrl });
      return reason === null
        ? { _tag: "Opening", target, again: false }
        : { _tag: "Outside", target, reason };
    }
    case "NoSession":
    case "NoMachine":
      return { _tag: "NoSession" };
    default:
      return { _tag: "Trouble", trouble: answer };
  }
};

/**
 * The tab's next view once it asked for a link. A link is framed only on the origin the session
 * named; its own word for where it goes is not trusted.
 */
export const viewOfLink = (
  answer: EmbedAnswer,
  target: Target,
  page: { readonly pageProtocol: string; readonly phoneApp: boolean; readonly now: number },
): View => {
  switch (answer._tag) {
    case "OtherServer":
      return { _tag: "Outside", target, reason: "other-server" };
    case "Link": {
      if (frameOriginOf(answer.url) !== target.mendOrigin)
        return { _tag: "Outside", target, reason: "other-server" };
      const reason = outsideReason({ ...page, mendUrl: answer.url });
      return reason === null
        ? { _tag: "Shown", target, url: answer.url, ready: false, shownAt: page.now }
        : { _tag: "Outside", target, reason };
    }
    case "NoSession":
    case "NoMachine":
      return { _tag: "NoSession" };
    default:
      return { _tag: "Trouble", trouble: answer };
  }
};
