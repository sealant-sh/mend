import type { Failure } from "#/api/client.ts";

import { failureWords, sentence, type Words } from "./words.ts";

/**
 * What renaming a session says (docs/blood-api.md, `POST /sessions/{id}/title`). Only its owner is
 * offered it, and the server decides again: what it refuses is said in its words.
 */

/** The longest name the server takes, in bytes (`api.MAX_NAME_BYTES`). */
export const NAME_BYTES = 200;

/** What a typed name comes to: a name to send, the one it already has, or why not. */
export type NameCheck = { readonly kind: "send"; readonly name: string } | { readonly kind: "same" } | { readonly kind: "refused"; readonly words: Words };

const bytes = (s: string): number => new TextEncoder().encode(s).length;

/** `typed`, against the session's name now (`current`): sent trimmed, as the server keeps it. */
export const checkName = (typed: string, current: string): NameCheck => {
  const name = typed.trim();
  if (name === "") return { kind: "refused", words: { title: "A name is needed.", detail: "Its name is as it was." } };
  if (name === current) return { kind: "same" };
  if (bytes(name) > NAME_BYTES) return { kind: "refused", words: { title: "That name is too long.", detail: `A name is at most ${NAME_BYTES} bytes. Its name is as it was.` } };
  return { kind: "send", name };
};

/** A refused rename, in the console's words, or the server's. */
export const renameSessionRefusal = (f: Failure): Words => {
  if (f.kind === "refused" && f.code === "invalid") return { title: "That name can't be used.", detail: sentence(f.message) };
  if (f.kind === "refused" && (f.status === 403 || f.status === 404)) return { title: "Only the session's owner renames it.", detail: "Its name is as it was." };
  return failureWords(f, "Renaming the session");
};

/** What a screen reader hears once the new name is shown. */
export const renamedWords = (name: string): string => `Renamed to ${name}.`;
