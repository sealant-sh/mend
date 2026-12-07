/**
 * Which paths from the server the live copy may write (ADR 0029, "The laptop's side", _Paths_).
 * Pure: the file system checks of each parent happen as the copy descends (`disk.ts`).
 */

/** The longest path the copy writes, in UTF-8 bytes. */
export const MAX_PATH_BYTES = 4096;

/** Why a path is refused, for the report. */
export type PathRefusal =
  | "empty"
  | "absolute"
  | "empty-segment"
  | "dot-segment"
  | "backslash"
  | "nul"
  | "git"
  | "too-long";

/**
 * Code points HFS+ ignores when it compares names, so `.g‌it` opens `.git` on a Mac. Git
 * refuses those spellings of `.git` for the same reason (`is_hfs_dotgit`).
 */
const HFS_IGNORED = /[‌-‏‪-‮⁪-⁯﻿]/gu;

const isGitSegment = (segment: string): boolean =>
  segment.replace(HFS_IGNORED, "").toLowerCase() === ".git";

const encoder = new TextEncoder();

/**
 * Null when the copy may use `path`: relative, no empty, `.` or `..` segment, no backslash or
 * NUL, no segment that is `.git` in any letter case, at most 4096 bytes. Otherwise why not.
 */
export const pathRefusal = (path: string): PathRefusal | null => {
  if (path === "") return "empty";
  if (path.includes("\u0000")) return "nul";
  if (path.includes("\\")) return "backslash";
  if (path.startsWith("/")) return "absolute";
  if (encoder.encode(path).byteLength > MAX_PATH_BYTES) return "too-long";
  for (const segment of path.split("/")) {
    if (segment === "") return "empty-segment";
    if (segment === "." || segment === "..") return "dot-segment";
    if (isGitSegment(segment)) return "git";
  }
  return null;
};

/** The segments of a path `pathRefusal` accepted. */
export const segmentsOf = (path: string): ReadonlyArray<string> => path.split("/");

/** How deep a path is: `a` is 1, `a/b` is 2. */
export const depthOf = (path: string): number => segmentsOf(path).length;

/** The key under which a file system that ignores case sees two paths as one. */
export const caseKey = (path: string): string => path.normalize("NFC").toLowerCase();
