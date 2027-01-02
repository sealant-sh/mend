import type { AddressCheck } from "#/api/generated.ts";

/**
 * A repository's address as a new project takes it: the server's rule (`api.url_problem`), here
 * too so the page can offer the address meant as a button. A bare `host.tld/path`, as copied from
 * a browser's address bar, is the https address meant; anything relative (`shop`, `./shop`,
 * `~/shop`) is never right. An address with a scheme, git's `host:path`, and an absolute path are
 * the server's to judge.
 */

const SSH_SHORT = /^(?:[^/@:]+@)?([^/:]+):/;

/** Whether `u` reads as git's short SSH form (`[user@]host:path`), which the server answers itself. */
const sshShort = (u: string): boolean => {
  const m = SSH_SHORT.exec(u);
  if (m === null) return false;
  const slash = u.indexOf("/");
  const colon = u.indexOf(":");
  if (colon === 0 || (slash !== -1 && slash < colon)) return false;
  return u.includes("@") || (m[1] ?? "").includes(".");
};

/** The https address `url` means when it is one given without its scheme, or "". */
export const meantUrl = (url: string): string => {
  const u = url.trim();
  if (u.includes("://") || u.startsWith("/")) return "";
  const slash = u.indexOf("/");
  if (slash <= 0) return "";
  const host = u.slice(0, slash);
  if (!host.includes(".") || host.startsWith(".") || host.endsWith(".") || host.startsWith("~")) return "";
  for (const c of u) {
    const b = c.codePointAt(0) ?? 0;
    if (b <= 32 || b >= 127 || c === "\\" || c === "@") return "";
  }
  if (u.slice(slash).replace(/\/+$/, "") === "") return "";
  return `https://${u}`;
};

/** What is wrong with `url` as an address with its scheme or an absolute path, with the address meant; null when nothing is. */
export const schemeProblem = (url: string): { readonly words: string; readonly meant: string } | null => {
  const u = url.trim();
  if (u === "" || u.includes("://") || u.startsWith("/") || sshShort(u)) return null;
  const meant = meantUrl(u);
  if (meant !== "") return { words: "Give the address with its scheme.", meant };
  return { words: "A repository is an https:// address, or an absolute path on the machine that runs sessions (one that starts with /).", meant: "" };
};

/** A look that stops the adding until the person says to add it anyway: nothing there, or no answer. */
export const asksFirst = (c: AddressCheck): boolean => c.reach === "not_found" || c.reach === "unreachable";

/** A look worth saying on the new project's page: it needs a login, or couldn't tell. */
const noted = (c: AddressCheck): boolean => c.reach === "private" || c.reach === "login_refused" || c.reach === "unclear";

const notes = new Map<string, AddressCheck>();

/** Keeps what the look found for the project just added, for its page to say once. */
export const rememberAdded = (project: string, c: AddressCheck): void => {
  if (noted(c)) notes.set(project, c);
};

/** What the look found for a project just added, said once: taken, it is gone. */
export const takeAdded = (project: string): AddressCheck | undefined => {
  const c = notes.get(project);
  notes.delete(project);
  return c;
};
