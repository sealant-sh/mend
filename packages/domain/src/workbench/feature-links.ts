/**
 * The file on GitHub, for Open file: only a project cloned from GitHub has one to open.
 * `git@github.com:o/r.git` and `https://github.com/o/r` both work.
 */
export const githubFileUrl = (
  originUrl: string | null,
  branch: string,
  path: string,
): string | null => {
  if (
    originUrl === null ||
    !path ||
    path.split("/").some((part) => part === ".." || part === "." || !part)
  )
    return null;
  const match =
    /^(?:https?:\/\/|git@|ssh:\/\/git@)github\.com[:/]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(
      originUrl.trim(),
    );
  if (match === null) return null;
  const [, owner, repo] = match;
  if (owner === undefined || repo === undefined) return null;
  const encodedPath = path.split("/").map(encodeURIComponent).join("/");
  return `https://github.com/${owner}/${repo}/blob/${encodeURIComponent(branch)}/${encodedPath}`;
};

/** Setup descriptions come from .mend/features.md. Never let a relative
 * destination navigate inside Mend or let a scheme open an app on the phone. */
export function featureHref(origin: string | null, branch: string, href: string) {
  if (/^https?:\/\//i.test(href)) return href;
  if (!href || /^[a-z][a-z0-9+.-]*:|^\/\/|\\/i.test(href)) return null;
  try {
    const target = new URL(href, "https://repo.invalid/.mend/features.md");
    if (target.origin !== "https://repo.invalid") return null;
    const path = decodeURIComponent(target.pathname.slice(1));
    const link = githubFileUrl(origin, branch, path);
    return link ? link + target.search + target.hash : null;
  } catch {
    return null;
  }
}
