/**
 * The New session composer's unsent prompt, kept in this browser for the person who wrote it, by
 * their id: another person who signs in here never sees it. Signing out forgets it. A browser that
 * keeps nothing keeps the draft in the page only.
 */

const PREFIX = "mend:new-session-draft";

/** The key a person's draft is kept under. */
export const draftKey = (person: string): string => `${PREFIX}:${person}`;

export const loadDraft = (person: string): string => {
  try {
    return window.localStorage.getItem(draftKey(person)) ?? "";
  } catch {
    return "";
  }
};

export const saveDraft = (person: string, text: string) => {
  try {
    if (text === "") window.localStorage.removeItem(draftKey(person));
    else window.localStorage.setItem(draftKey(person), text);
  } catch {
    // A browser that keeps nothing: the draft lives only in the page.
  }
};

/** Forgets the person's draft, and one an earlier console kept for no one in particular. */
export const forgetDrafts = (person: string) => {
  try {
    window.localStorage.removeItem(draftKey(person));
    window.localStorage.removeItem(PREFIX);
  } catch {
    // Nothing was kept.
  }
};
