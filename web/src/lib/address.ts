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

/** Path segments of a Git URL or filesystem path, without trailing slashes or `.git`. */
const repoSegments = (url: string): ReadonlyArray<string> => {
  const trimmed = url.trim().replace(/\/+$/, "").replace(/\.git$/i, "");
  if (trimmed === "") return [];
  // Split on `/` and on `:` for short SSH addresses (`git@host:owner/repo`).
  const path = trimmed.includes("://")
    ? (() => {
        try {
          return new URL(trimmed).pathname;
        } catch {
          return trimmed;
        }
      })()
    : sshShort(trimmed)
      ? trimmed.slice(trimmed.indexOf(":") + 1)
      : trimmed;
  return path.split("/").filter((s) => s !== "");
};

/** A repository's short name from its URL or path (`https://github.com/acme/api.git` -> `api`). */
export const repoShortName = (url: string): string => {
  const segs = repoSegments(url);
  return segs.at(-1) ?? url.trim();
};

/**
 * Labels for a project's repositories, in order: each repository's short name (`api`, `web`),
 * disambiguating duplicate basenames with `owner/repo` and falling back to the full address if
 * those also match.
 */
export const repoLabels = (urls: ReadonlyArray<string>): ReadonlyArray<string> => {
  const shorts = urls.map(repoShortName);
  const shortCounts = new Map<string, number>();
  for (const s of shorts) shortCounts.set(s, (shortCounts.get(s) ?? 0) + 1);
  const two = urls.map((u, i) => {
    const s = shorts[i] ?? "";
    if ((shortCounts.get(s) ?? 0) <= 1) return s;
    const segs = repoSegments(u);
    return segs.length >= 2 ? `${segs[segs.length - 2]}/${segs[segs.length - 1]}` : u.trim();
  });
  const twoCounts = new Map<string, number>();
  for (const t of two) twoCounts.set(t, (twoCounts.get(t) ?? 0) + 1);
  return urls.map((u, i) => ((twoCounts.get(two[i] ?? "") ?? 0) > 1 ? u.trim() : (two[i] ?? u.trim())));
};

/**
 * A project's repositories as a short summary: the single address when there is one, or the first
 * repository's short name and how many more (`api` and `2` -> "api and 2 more").
 */
export const repositoriesSummary = (urls: ReadonlyArray<string>): { readonly first: string; readonly more: number } => {
  const [first, ...rest] = urls;
  if (first === undefined) return { first: "No repository", more: 0 };
  if (rest.length === 0) return { first, more: 0 };
  return { first: repoShortName(first), more: rest.length };
};

/** A project's repositories as one plain string (`https://…` for one, `api and 2 more` for several). */
export const repositoriesText = (urls: ReadonlyArray<string>): string => {
  const { first, more } = repositoriesSummary(urls);
  return more === 0 ? first : `${first} and ${more} more`;
};
