import type { Failure } from "#/api/client.ts";
import type { KeyList } from "#/api/generated.ts";

import { day } from "./time.ts";
import { failureWords, sentence, type Words } from "./words.ts";

/**
 * A person's access keys in words (docs/blood-access.md, "Access keys and machines"): a key lets a
 * program, or mend on another computer, act as them in one organization without their password.
 * It is shown once, and only its SHA-256 is kept.
 */

export type AccessKey = KeyList["keys"][number];

/** How long a new key works, as the form offers it: 0 is never. */
export const KEY_DAYS: ReadonlyArray<{ readonly days: number; readonly label: string }> = [
  { days: 30, label: "30 days" },
  { days: 90, label: "90 days" },
  { days: 365, label: "A year" },
  { days: 0, label: "Never expires" },
];

/** A key's state and dates, in one line: "Made 1 Jan 2027 · expires 1 Apr 2027". */
export const keyLine = (k: AccessKey): string => {
  const made = `Made ${day(k.created_at)}`;
  const ends = k.expires_at ?? "";
  switch (k.state) {
    case "revoked":
      return `${made} · revoked`;
    case "expired":
      return `${made} · expired ${day(ends)}`;
    case "live":
      return `${made} · ${ends === "" ? "never expires" : `expires ${day(ends)}`}`;
  }
  return `${made} · ${sentence(k.state).replace(/\.$/, "").toLowerCase()}`;
};

/** Live keys first, then the newest. */
export const keysInOrder = (keys: ReadonlyArray<AccessKey>): ReadonlyArray<AccessKey> =>
  [...keys].sort((a, b) => Number(b.state === "live") - Number(a.state === "live") || b.created_at.localeCompare(a.created_at));

/** What a new key is for, said beside it while it is shown. */
export const madeWords = (org: string, expires: string): string => `This key acts as you in ${org}${expires === "" ? ", and never expires" : `, until ${day(expires)}`}.`;

export const keyRefusal = (f: Failure, what: string): Words => {
  if (f.kind === "refused" && f.code === "invalid") return { title: "That key can't be made as it is.", detail: sentence(f.message) };
  return failureWords(f, what);
};
