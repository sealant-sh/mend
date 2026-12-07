import * as path from "node:path";

import { originMatches } from "./origin.ts";

/** What the matcher reads of an adopted project. */
export interface CwdProjectLike {
  readonly name: string;
  readonly originUrl: string | null;
}

/**
 * A git remote URL reduced to `host/owner/name` so https, ssh, scp-style, and
 * `.git` spellings of the same repository compare equal. Null for anything
 * that is not a URL-ish remote (a local path stays a path).
 */
export const normalizeRemoteUrl = (raw: string | null): string | null => {
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  const scp = /^(?:[^@\s/]+@)?([^:/\s]+):(?!\/)(.+)$/.exec(trimmed);
  const url = /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]+@)?([^/\s:]+)(?::\d+)?\/(.+)$/i.exec(trimmed);
  const parts = url ?? scp;
  if (parts === null) return null;
  const [, host, rest] = parts;
  if (host === undefined || rest === undefined) return null;
  const repoPath = rest.replace(/\/+$/, "").replace(/\.git$/i, "");
  return `${host.toLowerCase()}/${repoPath.toLowerCase()}`;
};

/**
 * The store's name charset is /^[a-z0-9][a-z0-9._-]{0,63}$/ (server-enforced).
 * Derived defaults (a directory called "Mend") get normalized instead of
 * bounced; an explicit --name is sent as typed so the server's rule teaches.
 */
export const normalizeProjectName = (raw: string): string => {
  const slug = raw
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/-+$/, "");
  return slug === "" ? "project" : slug.slice(0, 64);
};

/** What the cwd says about itself — the inputs the project matcher needs. */
export interface CwdFacts {
  readonly cwd: string;
  /** `git rev-parse --show-toplevel`, or null outside a repository. */
  readonly repoRoot: string | null;
  /** `git remote get-url origin`, or null when there is none. */
  readonly originUrl: string | null;
}

/**
 * The cwd's adopted project, in order: a project adopted from this very
 * path; a project whose origin is the same remote as the cwd repo's origin
 * (normalized, so a GitHub-adopted project matches a clone of it anywhere);
 * a project named like the repository root (through the same normalization
 * adopt uses, so a checkout called "Mend" matches the project "mend").
 */
export const matchProjectByCwd = <P extends CwdProjectLike>(
  projects: ReadonlyArray<P>,
  facts: CwdFacts,
): P | undefined => {
  const root = facts.repoRoot ?? facts.cwd;
  const byPath = projects.find(
    (p) =>
      p.originUrl !== null &&
      !p.originUrl.includes("://") &&
      (root === p.originUrl ||
        facts.cwd === p.originUrl ||
        facts.cwd.startsWith(`${p.originUrl}/`)),
  );
  if (byPath !== undefined) return byPath;
  const remote = normalizeRemoteUrl(facts.originUrl);
  const byRemote =
    remote === null ? undefined : projects.find((p) => normalizeRemoteUrl(p.originUrl) === remote);
  if (byRemote !== undefined) return byRemote;
  const name = normalizeProjectName(path.basename(root));
  return projects.find((p) => p.name === name);
};

/** The adopted project a checkout hands off into, as `checkoutProjectOf` finds it. */
export type CheckoutProject<P> =
  | { readonly kind: "project"; readonly project: P }
  | { readonly kind: "refused"; readonly words: string }
  /** No project matches, and none was named: the checkout's origin may still be adopted. */
  | { readonly kind: "none" };

/**
 * The adopted project a checkout hands off into: `explicit` by name, else the one adopted from its
 * origin (or path, or named like it). Refused with words when the named project does not exist,
 * or the matched project has another origin: a handoff carries the checkout's commits, which only
 * a project of the same repository can take.
 */
export const checkoutProjectOf = <P extends CwdProjectLike>(
  projects: ReadonlyArray<P>,
  explicit: string | null,
  checkout: { readonly top: string; readonly originUrl: string | null },
): CheckoutProject<P> => {
  const found =
    explicit === null
      ? matchProjectByCwd(projects, {
          cwd: checkout.top,
          repoRoot: checkout.top,
          originUrl: checkout.originUrl,
        })
      : projects.find((project) => project.name === explicit);
  if (explicit !== null && found === undefined) {
    return { kind: "refused", words: `no adopted project named "${explicit}"` };
  }
  if (found === undefined) return { kind: "none" };
  const origin = checkout.originUrl;
  if (origin === null || !originMatches(origin, found.originUrl, checkout.top)) {
    return {
      kind: "refused",
      words: `this checkout's origin is ${origin ?? "not set"} · ${found.name}'s is ${found.originUrl ?? "not set"} · nothing was created`,
    };
  }
  return { kind: "project", project: found };
};
