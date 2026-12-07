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

/** What the tab shows. */
export type View =
  | { readonly _tag: "Looking" }
  | { readonly _tag: "NoSession" }
  | { readonly _tag: "Trouble"; readonly trouble: Trouble }
  | { readonly _tag: "Outside"; readonly sessionUrl: string; readonly reason: OutsideReason }
  | { readonly _tag: "Opening"; readonly sessionUrl: string; readonly again: boolean }
  | {
      readonly _tag: "Shown";
      readonly sessionUrl: string;
      readonly url: string;
      readonly origin: string;
      readonly ready: boolean;
      readonly shownAt: number;
    }
  | { readonly _tag: "Ended"; readonly sessionUrl: string };

/** The tab's next view once it knows the thread's session; `phoneApp` and `pageProtocol` from bb's page. */
export const viewOfSession = (
  answer: SessionAnswer,
  page: { readonly pageProtocol: string; readonly phoneApp: boolean },
): View => {
  switch (answer._tag) {
    case "Session": {
      const reason = outsideReason({ ...page, mendUrl: answer.sessionUrl });
      return reason === null
        ? { _tag: "Opening", sessionUrl: answer.sessionUrl, again: false }
        : { _tag: "Outside", sessionUrl: answer.sessionUrl, reason };
    }
    case "NoSession":
    case "NoMachine":
      return { _tag: "NoSession" };
    default:
      return { _tag: "Trouble", trouble: answer };
  }
};

/** The tab's next view once it asked for a link. */
export const viewOfLink = (
  answer: EmbedAnswer,
  sessionUrl: string,
  page: { readonly pageProtocol: string; readonly phoneApp: boolean; readonly now: number },
): View => {
  switch (answer._tag) {
    case "Link": {
      const origin = frameOriginOf(answer.url);
      if (origin === null)
        return { _tag: "Trouble", trouble: { _tag: "Failed", message: "Mend gave no web link" } };
      const reason = outsideReason({ ...page, mendUrl: answer.url });
      return reason === null
        ? { _tag: "Shown", sessionUrl, url: answer.url, origin, ready: false, shownAt: page.now }
        : { _tag: "Outside", sessionUrl, reason };
    }
    case "NoSession":
    case "NoMachine":
      return { _tag: "NoSession" };
    default:
      return { _tag: "Trouble", trouble: answer };
  }
};
