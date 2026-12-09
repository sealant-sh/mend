/**
 * Images pasted onto a session's terminal.
 *
 * A TUI's own Ctrl+V reads the clipboard of the machine it runs on — the
 * workspace container, which has none. What both harness TUIs do accept is a
 * pasted PATH to an image file: codex attaches it as an image input, claude
 * reads it. So the client uploads the bytes, Mend writes them under the
 * session's durable harness home (`sessions/<id>/harness-home/paste/`, mounted
 * read-write into every workspace the session gets at
 * `HARNESS_HOME_MOUNT_PATH`), and the terminal pastes the container path.
 *
 * Capture mode mounts nothing (ADR-0002), so there the bytes go into the live workspace's own
 * harness home through exec, at the same path (`SessionEngine.storePastedImage`); a session with no
 * live workspace answers "not live" rather than storing a file no workspace will see.
 *
 * The harness home, not the worktree: nothing to exclude from the change or
 * the checkpoints, nothing a `git clean -fdx` can take, and the directory
 * lives and dies with the session. `paste/` sits beside the relocated harness
 * state directories, so the settle-time state capture (which tars only those)
 * never carries the images.
 *
 * A person-layout executor (docs/adr/0016) writes a paste as the person who sent it, into their
 * own saved directory (`people/<account id>/paste/`), since nobody's user but root's may make a
 * directory in the harness home itself. Every writer keeps the file inside the directory it names
 * (the harness home, or the person's saved directory): it enters no link on the way, changes the
 * mode of no directory already there, and refuses rather than write anywhere else (mend#597 review,
 * finding 2: a `paste` link planted in the harness home led a root write, and a 0755 chmod, outside
 * it).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { posix } from "node:path";

import { Clock, Effect, Schema } from "effect";

import { savedDirOf } from "./harness-layout.ts";
import { HARNESS_HOME_MOUNT_PATH } from "./harness-state.ts";
import type { ContainedPlacement } from "./workspace-files.ts";

export const PASTED_IMAGE_DIR = "paste";
/** Match T3's per-image limit; Codex base64-encodes the file into each request carrying it. */
export const PASTED_IMAGE_MAX_BYTES = 10 * 1024 * 1024;

export const PASTED_IMAGE_TYPES = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
} as const;
export type PastedImageMediaType = keyof typeof PASTED_IMAGE_TYPES;

export class PastedImageError extends Schema.TaggedError<PastedImageError>()("PastedImageError", {
  reason: Schema.Literals(["not-an-image", "too-large", "write-failed"]),
  message: Schema.String,
}) {}

/** What a paste answers wherever it landed: the path the terminal pastes, the format, the size. */
export interface PlacedPastedImage {
  /** The file as the workspace sees it — what the terminal pastes. */
  readonly path: string;
  readonly mediaType: PastedImageMediaType;
  readonly bytes: number;
}

export interface StoredPastedImage {
  /** Where the bytes landed on this side of the mount. */
  readonly hostPath: string;
  /** The same file as the workspace sees it — what the terminal pastes. */
  readonly path: string;
  readonly mediaType: PastedImageMediaType;
  readonly bytes: number;
}

const startsWith = (bytes: Uint8Array, signature: ReadonlyArray<number>, at = 0): boolean =>
  signature.every((byte, index) => bytes[at + index] === byte);

/**
 * The format from the bytes themselves. A client's declared type is a claim;
 * codex reads the file's dimensions before attaching it, so a mislabelled
 * upload would fail silently at the far end instead of here.
 */
export const detectImageType = (bytes: Uint8Array): PastedImageMediaType | null => {
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (startsWith(bytes, [0x47, 0x49, 0x46, 0x38])) return "image/gif";
  if (startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) && startsWith(bytes, [0x57, 0x45, 0x42, 0x50], 8))
    return "image/webp";
  return null;
};

const pad = (value: number, width = 2) => String(value).padStart(width, "0");

/** `20260902-143012-3f9a.png` — sortable, unique enough, readable in a prompt. */
export const pastedImageName = (
  mediaType: PastedImageMediaType,
  now: Date,
  nonce: string,
): string => {
  const stamp =
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-` +
    `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `${stamp}-${nonce}.${PASTED_IMAGE_TYPES[mediaType]}`;
};

/** An accepted paste: its format from the bytes, and the file name it lands under. */
export interface CheckedPastedImage {
  readonly mediaType: PastedImageMediaType;
  readonly name: string;
}

/** Where a pasted image sits as the workspace sees it — what the terminal pastes. */
export const pastedImageWorkspacePath = (name: string): string =>
  posix.join(HARNESS_HOME_MOUNT_PATH, PASTED_IMAGE_DIR, name);

/**
 * Where a paste goes in a live workspace, and what keeps it there (`ContainedPlacement`). A shared
 * executor: the harness home's `paste/`, written as root, a new directory 0755 and the file 0644,
 * as before. A person executor (docs/adr/0016): the sender's own saved directory, written as them
 * alone: a new `paste/` is 0700 and the file 0600 (mend#615 review 3). Only the sender's own
 * processes read it, and only theirs need to: the turn a person attaches an image to runs as that
 * person (decision 6), and a terminal paste is the session owner's, into their own terminal.
 */
export const pastedImagePlacement = (
  name: string,
  /** The sender's account id in a person executor; null in a shared one. */
  person: string | null,
): { readonly path: string; readonly within: ContainedPlacement } => {
  if (person === null) {
    return {
      path: pastedImageWorkspacePath(name),
      within: { root: HARNESS_HOME_MOUNT_PATH, directoryMode: 0o755, fileMode: 0o644 },
    };
  }
  const saved = savedDirOf(HARNESS_HOME_MOUNT_PATH, person);
  return {
    path: posix.join(saved, PASTED_IMAGE_DIR, name),
    within: { root: saved, directoryMode: 0o700, fileMode: 0o600 },
  };
};

const drawNonce = () => Math.random().toString(16).slice(2, 6).padEnd(4, "0");

/**
 * The nonce of a paste written inside a live workspace (capture mode), where a name already taken
 * fails the write in the workspace and no fresh draw follows: 8 hex digits, so two pastes in one
 * second share a name 1 time in 4 billion rather than 1 in 65,536.
 */
export const workspacePasteNonce = (): string => crypto.randomUUID().slice(0, 8);

/**
 * How many names one paste tries. Two pastes in the same second share a name 1 time in 65,536; the
 * second draws again rather than fail, so a run of names already taken is all that refuses it.
 */
const PASTED_IMAGE_NAME_TRIES = 4;

/** Refuse what is too large or not an image, before any byte is written; name what is not. */
export const checkPastedImage = Effect.fnUntraced(function* (
  bytes: Uint8Array,
  options: { readonly now?: Date; readonly nonce?: string } = {},
) {
  if (bytes.byteLength > PASTED_IMAGE_MAX_BYTES) {
    return yield* new PastedImageError({
      reason: "too-large",
      message: `The image is ${Math.ceil(bytes.byteLength / 1024 / 1024)} MB; the limit is ${PASTED_IMAGE_MAX_BYTES / 1024 / 1024} MB.`,
    });
  }
  const mediaType = detectImageType(bytes);
  if (mediaType === null) {
    return yield* new PastedImageError({
      reason: "not-an-image",
      message: "Only PNG, JPEG, GIF, and WebP images can be pasted.",
    });
  }
  const name = pastedImageName(
    mediaType,
    options.now ?? new Date(yield* Clock.currentTimeMillis),
    options.nonce ?? drawNonce(),
  );
  return { mediaType, name } satisfies CheckedPastedImage;
});

/**
 * Write one pasted image into the session's harness home on this machine — the co-located store,
 * where that directory is mounted into every workspace the session gets. `harnessHome` is the
 * host-side directory (`harnessHomePathOf` in the store); the directory is created if the session
 * has not launched yet, and the launch mounts it. Capture mode mounts nothing: the engine writes
 * into the live workspace instead (`SessionEngine.storePastedImage`).
 */
export const storePastedImage = Effect.fnUntraced(function* (
  harnessHome: string,
  bytes: Uint8Array,
  options: { readonly now?: Date; readonly nonce?: string } = {},
) {
  const now = options.now ?? new Date(yield* Clock.currentTimeMillis);
  const checked = yield* checkPastedImage(bytes, { ...options, now });
  const { mediaType } = checked;
  const failed = (message: string) =>
    new PastedImageError({
      reason: "write-failed",
      message: `Could not store the image: ${message}`,
    });
  // The harness home is Mend's, made here before a launch; everything below it is the workspace's
  // too (mounted read-write), so the write enters no link there.
  yield* Effect.try({
    try: () => fs.mkdirSync(harnessHome, { recursive: true, mode: 0o755 }),
    catch: (cause) => failed(cause instanceof Error ? cause.message : String(cause)),
  });
  // The workspace reads the file as whatever uid the harness runs under; the mode-keeper in
  // harness-state.ts widens the tree too, but only every 15 s — a paste must be readable the
  // instant the path lands.
  // A name another paste took draws a fresh nonce; `options.nonce` names the first try only.
  let name = checked.name;
  for (let tries = 1; ; tries += 1) {
    const refused = yield* Effect.try({
      try: () =>
        placeContained(
          { root: harnessHome, directoryMode: 0o755, fileMode: 0o644 },
          [PASTED_IMAGE_DIR],
          name,
          bytes,
        ),
      catch: (cause) => failed(cause instanceof Error ? cause.message : String(cause)),
    });
    if (refused === null) break;
    if (!refused.taken || tries === PASTED_IMAGE_NAME_TRIES) return yield* failed(refused.reason);
    name = pastedImageName(mediaType, now, drawNonce());
  }
  const hostPath = path.join(harnessHome, PASTED_IMAGE_DIR, name);
  return {
    hostPath,
    path: pastedImageWorkspacePath(name),
    mediaType,
    bytes: bytes.byteLength,
  } satisfies StoredPastedImage;
});

/**
 * Where Mend keeps a session's pasted images while no workspace of it is up (SLNT-1669), under the
 * session's state directory on this machine and outside its harness home, so no harvest or restore
 * ever carries them. A capture-mode paste into a stopped conversation lands here while the resume
 * builds its workspace; the resumed agent's launch places each image into the workspace, at the path
 * the paste answered, before the agent is sent any turn (`PastedImages.placeKept`).
 *
 * `shared/<name>` is placed into the harness home's `paste/`, as root; `people/<account id>/<name>`
 * into that person's saved directory, as them where the executor runs per person. A kept image is
 * published whole by a link of a finished file (`.new/`), and claimed for placing by a rename into
 * `.claimed/`, so two placers never both place it and a failed placing puts it back.
 */
export const KEPT_PASTED_IMAGES_DIR = "pasted-images-kept";

/** One image Mend keeps for a session's next workspace: its file name, and whose it is. */
export interface KeptPastedImage {
  readonly name: string;
  /** The sender, when it goes into their saved directory; null for the harness home's `paste/`. */
  readonly person: string | null;
}

/** An image claimed for placing: its bytes, and its end once placed or not. */
export interface ClaimedPastedImage {
  readonly bytes: Uint8Array;
  /** Placed: forgotten. Not placed: kept again for the next workspace. */
  readonly release: (placed: boolean) => Effect.Effect<void>;
}

const keptFileOf = (root: string, image: KeptPastedImage): string =>
  image.person === null
    ? path.join(root, "shared", image.name)
    : path.join(root, "people", image.person, image.name);

const plainEntry = (name: string): boolean =>
  name !== "" && name !== "." && name !== ".." && !name.includes("/") && !name.startsWith(".");

/** Keep `bytes` as `image` under `root` (the session's `KEPT_PASTED_IMAGES_DIR`). */
export const keepPastedImage = (root: string, image: KeptPastedImage, bytes: Uint8Array) =>
  Effect.try({
    try: () => {
      if (!plainEntry(image.name) || (image.person !== null && !plainEntry(image.person)))
        throw new Error("not a plain path");
      const target = keptFileOf(root, image);
      const staging = path.join(root, ".new");
      fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
      fs.mkdirSync(staging, { recursive: true, mode: 0o700 });
      const written = path.join(staging, crypto.randomUUID());
      fs.writeFileSync(written, bytes, { mode: 0o600, flag: "wx" });
      try {
        // A link never replaces a file already there: a name taken fails the paste, not the other.
        fs.linkSync(written, target);
      } finally {
        fs.rmSync(written, { force: true });
      }
    },
    catch: (cause) =>
      new PastedImageError({
        reason: "write-failed",
        message: `Could not keep the image for the session's workspace: ${
          cause instanceof Error ? cause.message : String(cause)
        }`,
      }),
  });

const entriesOf = (directory: string): ReadonlyArray<string> => {
  try {
    return fs.readdirSync(directory).filter(plainEntry);
  } catch {
    return [];
  }
};

/** The images kept under `root`, oldest name first; none when nothing was ever kept. */
export const keptPastedImages = (root: string): Effect.Effect<ReadonlyArray<KeptPastedImage>> =>
  Effect.sync(() =>
    [
      ...entriesOf(path.join(root, "shared")).map((name) => ({ name, person: null })),
      ...entriesOf(path.join(root, "people")).flatMap((person) =>
        entriesOf(path.join(root, "people", person)).map((name) => ({ name, person })),
      ),
    ].toSorted((a, b) => a.name.localeCompare(b.name)),
  );

/**
 * Claim one kept image for placing: null when another placer claimed it first or it is gone. The
 * claim is a rename, so only one placer ever holds it.
 */
export const claimKeptPastedImage = (
  root: string,
  image: KeptPastedImage,
): Effect.Effect<ClaimedPastedImage | null> =>
  Effect.sync(() => {
    const kept = keptFileOf(root, image);
    const claims = path.join(root, ".claimed");
    const claimed = path.join(claims, crypto.randomUUID());
    try {
      fs.mkdirSync(claims, { recursive: true, mode: 0o700 });
      fs.renameSync(kept, claimed);
    } catch {
      return null;
    }
    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(fs.readFileSync(claimed));
    } catch {
      // Unreadable once claimed: put back as it was for the next placer to try.
      try {
        fs.renameSync(claimed, kept);
      } catch {
        // Left claimed: never placed twice.
      }
      return null;
    }
    const release = (placed: boolean) =>
      Effect.sync(() => {
        try {
          if (placed) fs.rmSync(claimed, { force: true });
          else fs.renameSync(claimed, kept);
        } catch {
          // Left where it is: never placed twice, at worst not placed again.
        }
      });
    return { bytes, release };
  });

const codeOf = (error: unknown): string =>
  error instanceof Error && "code" in error && typeof error.code === "string"
    ? error.code
    : "error";

/**
 * `bytes` as `<within.root>/<directories…>/<name>` on this machine, the way the workspace's writer
 * puts a file (`SCRIPT_CONTAINED_PUT_FUNCTION`): each directory reached through the descriptor of
 * the one above it and through no link (`/proc/self/fd/<n>/…`, or `/dev/fd/<n>/…` where that is
 * proved to reach it; with neither, nothing is written), a missing one made with `directoryMode`
 * in its `mkdir` (under this process's umask, as before) and none changed after, and the file
 * created once at its name, exclusively and through no link, 0600, then set `fileMode` through its
 * own descriptor. A link planted in the harness home refuses the write.
 *
 * A rename of a directory while it writes needs no guard: the harness home is mounted into the
 * workspace, and `rename(2)` never crosses a mount (`EXDEV`), so a workspace can only move the file
 * among the files it already holds there. Nothing is renamed or removed by name here.
 *
 * Null once written; else why not, naming paths only.
 */
export const writeContained = (
  within: ContainedPlacement,
  directories: ReadonlyArray<string>,
  name: string,
  bytes: Uint8Array,
): string | null => placeContained(within, directories, name, bytes)?.reason ?? null;

/** Why `writeContained` wrote nothing, and whether only because `name` was already there. */
interface ContainedRefusal {
  readonly reason: string;
  readonly taken: boolean;
}

const refuse = (reason: string): ContainedRefusal => ({ reason, taken: false });

const placeContained = (
  within: ContainedPlacement,
  directories: ReadonlyArray<string>,
  name: string,
  bytes: Uint8Array,
): ContainedRefusal | null => {
  const c = fs.constants;
  if (
    name === "" ||
    name.includes("/") ||
    [name, ...directories].some((part) => part === "." || part === ".." || part.includes("/"))
  ) {
    return refuse("not a plain path");
  }
  let real: string;
  try {
    real = fs.realpathSync(within.root);
  } catch {
    return refuse(`could not enter ${within.root}`);
  }
  const enterFlags = c.O_RDONLY | c.O_DIRECTORY | c.O_NOFOLLOW;
  let dfd: number;
  try {
    dfd = fs.openSync(real, enterFlags);
  } catch {
    return refuse(`could not enter ${within.root}`);
  }
  const fdDir = descriptorDirectory(dfd);
  let shown = within.root;
  const at = (entry: string) => `${fdDir}${dfd}/${entry}`;
  const linkOrNot = (entry: string) => {
    try {
      return fs.lstatSync(at(entry)).isSymbolicLink() ? "a link" : "not a directory";
    } catch {
      return "not a directory";
    }
  };
  let fd: number | undefined;
  try {
    if (fdDir === null) {
      return refuse(`no /proc/self/fd or /dev/fd here to keep the write inside ${within.root}`);
    }
    for (const part of directories) {
      let next: number;
      try {
        next = fs.openSync(at(part), enterFlags);
      } catch (error) {
        if (codeOf(error) !== "ENOENT") return refuse(`${linkOrNot(part)}: ${shown}/${part}`);
        try {
          fs.mkdirSync(at(part), { mode: within.directoryMode });
        } catch (mkdirError) {
          if (codeOf(mkdirError) !== "EEXIST") {
            return refuse(`could not make ${shown}/${part} (${codeOf(mkdirError)})`);
          }
        }
        try {
          next = fs.openSync(at(part), enterFlags);
        } catch {
          return refuse(`${linkOrNot(part)}: ${shown}/${part}`);
        }
      }
      fs.closeSync(dfd);
      dfd = next;
      shown = `${shown}/${part}`;
    }
    try {
      fd = fs.openSync(at(name), c.O_WRONLY | c.O_CREAT | c.O_EXCL | c.O_NOFOLLOW, 0o600);
    } catch (error) {
      const taken = codeOf(error) === "EEXIST";
      return {
        reason: `${taken ? "already there" : "could not create"}: ${shown}/${name}`,
        taken,
      };
    }
    try {
      fs.writeFileSync(fd, bytes);
      fs.fchmodSync(fd, within.fileMode);
    } catch (error) {
      try {
        fs.ftruncateSync(fd, 0);
      } catch {
        // Nothing more to take back.
      }
      return refuse(`could not write (${codeOf(error)})`);
    }
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    fs.closeSync(dfd);
  }
};

/**
 * The first of `/proc/self/fd/` and `/dev/fd/` through which `<base><fd>/.` is the directory `fd`
 * holds, so a path under it reaches that directory whatever its name is now; null when neither
 * does (macOS's `/dev/fd` opens a descriptor, it does not walk into one).
 */
const descriptorDirectory = (fd: number): string | null => {
  const held = fs.fstatSync(fd);
  for (const base of ["/proc/self/fd/", "/dev/fd/"]) {
    try {
      const seen = fs.statSync(`${base}${fd}/.`);
      if (seen.dev === held.dev && seen.ino === held.ino) return base;
    } catch {
      // Not here.
    }
  }
  return null;
};
