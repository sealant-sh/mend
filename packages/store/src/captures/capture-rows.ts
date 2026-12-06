import { packIdxKeyOf } from "./keys.ts";

// ─── What a capture row names ───────────────────────────────────────────────

/**
 * Read from a `captures` row's stored `sections` (JSON, decoded by nobody): what retention keeps
 * alive and what a register must find un-condemned. Leniently: whatever a section lists is named,
 * whatever its `format` says — keeping a listed object alive is never the loss.
 */
const stringsOf = (section: unknown, field: string): ReadonlyArray<string> => {
  if (typeof section !== "object" || section === null) return [];
  const value: unknown = Reflect.get(section, field);
  return Array.isArray(value) ? value.filter((key): key is string => typeof key === "string") : [];
};

const rowPacksOf = (section: unknown): ReadonlyArray<string> => stringsOf(section, "packs");

/**
 * A chunked section's dir packs (format 2, sealantd PR #99). Read whatever the section lists,
 * whatever its `format` says: keeping a listed object alive is never the loss.
 */
const rowDirPacksOf = (section: unknown): ReadonlyArray<string> => stringsOf(section, "dir_packs");

/** A format-1 root is a key (`…/trees/<sha256>`); a format-2 root is a digest and names no object. */
const rowTreeOf = (section: unknown): ReadonlyArray<string> => {
  if (typeof section !== "object" || section === null) return [];
  const root: unknown = Reflect.get(section, "root");
  return typeof root === "string" && root.includes("/trees/") ? [root] : [];
};

/**
 * The bulk sections captured on other platforms that a row carries (`other_bulk`, sealantd PR
 * #101), whatever their keys say: each is another platform's dependency tree, restorable only
 * while every object it names lives, however many captures ago it was built.
 */
const otherBulkOf = (sections: object): ReadonlyArray<unknown> => {
  const other: unknown = Reflect.get(sections, "other_bulk");
  if (typeof other !== "object" || other === null || Array.isArray(other)) return [];
  const entries: ReadonlyArray<unknown> = Object.values(other);
  return entries;
};

/** Every chunked section a row names: the workspace, the bulk section, every other platform's. */
const chunkedSectionsOf = (sections: object): ReadonlyArray<unknown> => [
  Reflect.get(sections, "workspace"),
  Reflect.get(sections, "bulk"),
  ...otherBulkOf(sections),
];

/** Every object key a capture row's sections name. */
export const keysOfSections = (sections: unknown): ReadonlyArray<string> => {
  if (typeof sections !== "object" || sections === null) return [];
  return [
    ...rowPacksOf(Reflect.get(sections, "git")).flatMap((key) => [key, packIdxKeyOf(key)]),
    ...chunkedSectionsOf(sections).flatMap((section) => [
      ...rowPacksOf(section),
      ...rowTreeOf(section),
      ...rowDirPacksOf(section),
    ]),
    // The worktree metadata document's packs are the workspace section's own (sealantd), and
    // register refuses one that is not; named anyway, since keeping one alive is never the loss.
    ...rowPacksOf(worktreeMetaOf(sections)),
  ];
};

/**
 * The pack index keys (`….idx`) a capture row's chunked sections list as packs or dir packs: none,
 * for every capture sealantd writes. An index key names its pack's digest, not its own bytes',
 * so nothing that reads one back can tell a chunk pack stored there from other bytes that pass
 * as a git pack index. A register refuses such a capture; a seal an older server recorded over
 * one never stands (`sealStandingOf`; Astra review, 2026-10-02).
 */
export const chunkedIndexKeysOf = (sections: unknown): ReadonlyArray<string> => {
  if (typeof sections !== "object" || sections === null) return [];
  return [
    ...chunkedSectionsOf(sections).flatMap((section) => [
      ...rowPacksOf(section),
      ...rowDirPacksOf(section),
    ]),
    ...rowPacksOf(worktreeMetaOf(sections)),
  ].filter((key) => key.endsWith(".idx"));
};

/** A row's `workspace.worktree_meta`, whatever it holds. */
const worktreeMetaOf = (sections: object): unknown => {
  const workspace: unknown = Reflect.get(sections, "workspace");
  return typeof workspace === "object" && workspace !== null
    ? Reflect.get(workspace, "worktree_meta")
    : undefined;
};

/**
 * The `…/trees/` prefixes a row's format-1 roots live under. A format-1 root names its children
 * by key, and sealantd writes every dir object of one tree under the prefix its root has (the
 * epoch that built it), so a root that lives keeps every `trees/` object under its prefix alive
 * — without reading one dir object. A section carried from an older epoch (a bulk section that
 * rides along until the next bulk snap, or another platform's in `other_bulk`, which rides along
 * for good) keeps its whole tree that way.
 */
export const treePrefixesOfSections = (sections: unknown): ReadonlyArray<string> => {
  if (typeof sections !== "object" || sections === null) return [];
  return chunkedSectionsOf(sections)
    .flatMap(rowTreeOf)
    .map((root) => root.slice(0, root.lastIndexOf("/trees/") + "/trees/".length));
};

/** The worktree a capture object key belongs to (`captures/<worktree>/…`), or null. */
export const captureKeyOwner = (key: string): string | null => {
  const match = /^captures\/([^/]+)\//.exec(key);
  return match?.[1] ?? null;
};
