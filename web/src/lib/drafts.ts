/**
 * Unsent prompts, kept in this browser for the person who wrote them, by their id: the New session
 * composer's, and each session's composer's. Another person who signs in here never sees them, and
 * signing out forgets them. A browser that keeps nothing keeps a draft in the page only.
 */

const PREFIX = "mend:new-session-draft";
const SESSION_PREFIX = "mend:prompt-draft";

/** The key a person's New session draft is kept under; with `session`, that session's. */
export const draftKey = (person: string, session?: string): string => (session === undefined ? `${PREFIX}:${person}` : `${SESSION_PREFIX}:${person}:${session}`);

export const loadDraft = (person: string, session?: string): string => {
  try {
    return window.localStorage.getItem(draftKey(person, session)) ?? "";
  } catch {
    return "";
  }
};

export const saveDraft = (person: string, text: string, session?: string) => {
  try {
    if (text === "") window.localStorage.removeItem(draftKey(person, session));
    else window.localStorage.setItem(draftKey(person, session), text);
  } catch {
    // A browser that keeps nothing: the draft lives only in the page.
  }
};

/** Forgets the person's drafts, and one an earlier console kept for no one in particular. */
export const forgetDrafts = (person: string) => {
  try {
    const mine = `${SESSION_PREFIX}:${person}:`;
    for (const key of Object.keys(window.localStorage)) if (key.startsWith(mine)) window.localStorage.removeItem(key);
    window.localStorage.removeItem(draftKey(person));
    window.localStorage.removeItem(PREFIX);
  } catch {
    // Nothing was kept.
  }
};
