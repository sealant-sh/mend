import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

/**
 * The workspace images one pairing loaded from its server's archive, and which project last ran
 * each. An archive saved by digest carries no name, so the node names what it loads (see
 * {@link loadedImageReference}) and records it here, in the pairing's state directory. The
 * ledger is how the node finds an image again after a restart, which images a newer one has
 * replaced, and what revoke removes. The node never removes an image it has no entry for.
 */
export interface LoadedImage {
  /** The digest the server published, `sha256:<64 hex>`. */
  readonly digest: string;
  /** The local image ID `docker image load` produced (differs from `digest` on containerd). */
  readonly imageId: string;
  /** The name the node gave it: `mend-node/<pairing>/<repository>:<tag>`. */
  readonly reference: string;
  /** Epoch ms each project last started a container from it. Empty until one has. */
  readonly lastRunByProject: Readonly<Record<string, number>>;
}

const LEDGER_FILE = "loaded-images.json";
const LEDGER_VERSION = 1;
const STRICT_SHA256_RE = /^sha256:[a-f0-9]{64}$/;
/** Docker's own limits: a path component and a tag. */
const REPOSITORY_COMPONENT_RE = /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*$/;
const TAG_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;
export const LOADED_IMAGE_REPOSITORY_ROOT = "mend-node";

export const loadedImagesLedgerPath = (nodeStateRoot: string): string =>
  path.join(nodeStateRoot, LEDGER_FILE);

const repositoryComponent = (value: string | undefined): string => {
  const last = (value ?? "").split("/").pop() ?? "";
  const cleaned = last
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[._-]+/, "")
    .replace(/[._-]+$/, "")
    .slice(0, 64);
  return REPOSITORY_COMPONENT_RE.test(cleaned) ? cleaned : "workspace";
};

const tagPrefix = (value: string | undefined): string => {
  const cleaned = (value ?? "")
    .replace(/[^A-Za-z0-9_.-]+/g, "-")
    .replace(/^[.-]+/, "")
    .replace(/[.-]+$/, "")
    .slice(0, 64);
  return cleaned.length > 0 && TAG_RE.test(cleaned) ? `${cleaned}-` : "";
};

/**
 * The name the node gives an image it loaded: Mend's (`mend-node`), this pairing's (the state
 * directory's `n-<hash>`, so two pairings on one computer never share a name), the server's
 * repository and tag for it, and the first 12 hex of its digest. For example
 * `mend-node/n-0123456789abcdef/sealant-workspace-custom:plan-8672b8b86089-a6520d2e8c03`.
 */
export const loadedImageReference = (input: {
  readonly nodeStateRoot: string;
  readonly digest: string;
  readonly repository: string | undefined;
  readonly tag: string | undefined;
}): string => {
  const pairing = repositoryComponent(path.basename(input.nodeStateRoot));
  const repository = repositoryComponent(input.repository);
  const hex = input.digest.replace(/^sha256:/, "").slice(0, 12);
  return `${LOADED_IMAGE_REPOSITORY_ROOT}/${pairing}/${repository}:${tagPrefix(input.tag)}${hex}`;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const parseEntry = (value: unknown): LoadedImage | null => {
  if (!isRecord(value)) return null;
  const { digest, imageId, reference, lastRunByProject } = value;
  if (typeof digest !== "string" || !STRICT_SHA256_RE.test(digest)) return null;
  if (typeof imageId !== "string" || !STRICT_SHA256_RE.test(imageId)) return null;
  if (
    typeof reference !== "string" ||
    !reference.startsWith(`${LOADED_IMAGE_REPOSITORY_ROOT}/`) ||
    reference.includes("@")
  ) {
    return null;
  }
  const runs: Record<string, number> = {};
  if (isRecord(lastRunByProject)) {
    for (const [project, at] of Object.entries(lastRunByProject)) {
      if (project.length > 0 && typeof at === "number" && Number.isFinite(at)) runs[project] = at;
    }
  }
  return { digest, imageId, reference, lastRunByProject: runs };
};

/** Read the ledger; a missing or unreadable one is empty (the node then downloads again). */
export const readLoadedImages = (ledgerPath: string): ReadonlyArray<LoadedImage> => {
  try {
    if (!fs.existsSync(ledgerPath)) return [];
    const parsed: unknown = JSON.parse(fs.readFileSync(ledgerPath, "utf8"));
    if (!isRecord(parsed) || parsed["version"] !== LEDGER_VERSION) return [];
    const images = Array.isArray(parsed["images"]) ? parsed["images"] : [];
    const byDigest = new Map<string, LoadedImage>();
    for (const raw of images) {
      const entry = parseEntry(raw);
      if (entry !== null) byDigest.set(entry.digest, entry);
    }
    return Array.from(byDigest.values());
  } catch {
    return [];
  }
};

/** Write the ledger atomically, mode 0600, creating its directory 0700. */
export const writeLoadedImages = (ledgerPath: string, images: ReadonlyArray<LoadedImage>): void => {
  fs.mkdirSync(path.dirname(ledgerPath), { recursive: true, mode: 0o700 });
  const tmp = `${ledgerPath}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ version: LEDGER_VERSION, images }), {
    encoding: "utf8",
    mode: 0o600,
  });
  fs.renameSync(tmp, ledgerPath);
};

/**
 * The loaded images a newer one has replaced: every image that has run for some project but is
 * no longer the most recently run image of any project. An image that has never run (no project
 * named it, or its launch failed after the load) is kept: nothing says what replaced it, and
 * revoke removes it. Two projects that share an image keep it while either still runs it last.
 */
export const supersededLoadedImages = (
  images: ReadonlyArray<LoadedImage>,
): ReadonlyArray<LoadedImage> => {
  const latestByProject = new Map<string, { readonly digest: string; readonly at: number }>();
  for (const image of images) {
    for (const [project, at] of Object.entries(image.lastRunByProject)) {
      const current = latestByProject.get(project);
      if (current === undefined || at > current.at) {
        latestByProject.set(project, { digest: image.digest, at });
      }
    }
  }
  const latestDigests = new Set(Array.from(latestByProject.values(), (latest) => latest.digest));
  return images.filter(
    (image) => Object.keys(image.lastRunByProject).length > 0 && !latestDigests.has(image.digest),
  );
};
