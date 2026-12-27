import { useSyncExternalStore } from "react";

import { readDraft, subscribeDrafts, writeDraft } from "#/lib/drafts";

/** What a person wrote in the Land dialog and hasn't landed. */
export interface LandDraft {
  /** Null while the title is as Mend would write it. */
  readonly title: string | null;
  readonly body: string;
}

const parseLandDraft = (stored: string): LandDraft => {
  if (stored === "") return { title: null, body: "" };
  try {
    const value: unknown = JSON.parse(stored);
    if (typeof value === "object" && value !== null && "title" in value && "body" in value) {
      const { title, body } = value;
      if ((typeof title === "string" || title === null) && typeof body === "string")
        return { title, body };
    }
  } catch {
    // A draft that no longer parses is no draft.
  }
  return { title: null, body: "" };
};

/** The title and description, kept as a draft so closing the dialog or a reload keeps them. */
export const useLandDraft = (key: string) => {
  const stored = useSyncExternalStore(
    subscribeDrafts,
    () => readDraft(key),
    () => "",
  );
  const draft = parseLandDraft(stored);
  return {
    draft,
    setDraft: (next: LandDraft) =>
      writeDraft(key, next.title === null && next.body === "" ? "" : JSON.stringify(next)),
    clear: () => writeDraft(key, ""),
  };
};
