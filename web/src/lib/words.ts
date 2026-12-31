import type { Failure } from "#/api/client.ts";

/**
 * What a page says about a failure: a short bold lead and the sentences after it. It comes from
 * the server's code and words (`api.ErrorBody`), never from an exception's text, and a failure
 * nobody planned for still says what to do next.
 */
export interface Words {
  readonly title: string;
  readonly detail: string;
}

/** The server's words as a sentence: a capital first letter, and a full stop. */
export const sentence = (text: string): string => {
  const t = text.trim();
  if (t === "") return "";
  // Only a plain first word takes a capital: a branch, a host or a path keeps its own spelling
  // ("mend/fix-cart is protected", "gitlab.com is not GitHub").
  const first = /^[a-z]+(?=[\s,:;!?]|\.(?:\s|$)|$)/.test(t) ? t.charAt(0).toUpperCase() + t.slice(1) : t;
  return /[.!?]$/.test(first) ? first : `${first}.`;
};

/** A wait in seconds, in words: "a second", "10 seconds", "3 minutes". */
export const waitWords = (seconds: number): string => {
  if (seconds <= 1) return "a second";
  if (seconds < 90) return `${seconds} seconds`;
  const minutes = Math.round(seconds / 60);
  return minutes === 1 ? "a minute" : `${minutes} minutes`;
};

/** The words for any failure of a request, when the page has none of its own for it. */
export const failureWords = (failure: Failure, what: string): Words => {
  switch (failure.kind) {
    case "unreachable":
      return {
        title: "Mend's server didn't answer.",
        detail: `Check your connection, or wait a minute and try again. ${what} may not have happened.`,
      };
    case "unreadable":
      return {
        title: "Mend's answer couldn't be read.",
        detail: `The server answered with something this page doesn't understand (status ${failure.status}). Reload the page. If it happens again, the server's log may say why.`,
      };
    case "refused": {
      if (failure.status === 429 || failure.status === 503) {
        const wait = failure.retryAfter === null ? "a little while" : waitWords(failure.retryAfter);
        return { title: "Mend is busy.", detail: `${sentence(failure.message) || "The server asked to wait."} Try again in ${wait}.` };
      }
      if (failure.status >= 500) {
        return {
          title: "Mend's server failed to answer.",
          detail: `${sentence(failure.message) || "Something went wrong on the server."} Try again. If it happens again, the server's log says why.`,
        };
      }
      if (failure.message !== "") return { title: "Mend refused that.", detail: sentence(failure.message) };
      return { title: "Mend refused that.", detail: `The server answered ${failure.status} with no reason. Reload the page and try again.` };
    }
  }
};

/** Whether `failure` is the server's 401: nobody is signed in in this browser. */
export const signedOut = (failure: Failure): boolean => failure.kind === "refused" && failure.status === 401;
