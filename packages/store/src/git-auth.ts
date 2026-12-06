import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { gitRemoteLocation, type GitAuthMode } from "@mend/domain/workbench";
import { Config, Effect, Layer, Option, Schema } from "effect";
import * as Context from "effect/Context";

import { pathExists } from "./fs-async.ts";
import { mendHomeConfig } from "./paths.ts";

/**
 * Host-side git authentication (docs/GIT-ACCESS.md): the one seam every
 * remote git operation resolves its credential through. Two modes —
 * `mend-key` (the calling user's Mend-generated key, one per user, held on
 * this host) and `bridge` (a connected agent). Nothing outside this file
 * decides how a remote is reached.
 */

/** `ssh-keygen` could not run or exited nonzero, or the key's files could not be read or written. */
export class KeygenError extends Schema.TaggedError<KeygenError>()("KeygenError", {
  stderr: Schema.String,
}) {}

/** A step on the key's files: a disk that refuses it (`EACCES`, `ENOSPC`) fails typed. */
const keyFiles = <A>(run: () => Promise<A>): Effect.Effect<A, KeygenError> =>
  Effect.tryPromise({
    try: run,
    catch: (cause) =>
      new KeygenError({ stderr: cause instanceof Error ? cause.message : String(cause) }),
  });

export interface MendKeyInfo {
  /** OpenSSH public key line — what the user adds to their git account (or a repo's deploy keys). */
  readonly publicKey: string;
  /** `ssh-keygen -lf` output: size, hash, comment, type. */
  readonly fingerprint: string;
  /** Absolute private key path on this host; never leaves it. */
  readonly privateKeyPath: string;
}

/** Where the Mend keys live (`users/<id>/id_ed25519` under it). Overridable for tests only. */
export class MendKeysConfig extends Context.Service<
  MendKeysConfig,
  {
    readonly root: string;
  }
>()("@mend/store/MendKeysConfig") {
  static readonly layerFor = (root: string): Layer.Layer<MendKeysConfig> =>
    Layer.succeed(MendKeysConfig, { root });

  /** `MEND_KEYS_ROOT`, else `<mend home>/keys`, read through the current `ConfigProvider`. */
  static readonly layer: Layer.Layer<MendKeysConfig, Config.ConfigError> = Layer.effect(
    MendKeysConfig,
    Effect.gen(function* () {
      const configured = yield* Config.option(Config.String("MEND_KEYS_ROOT"));
      return {
        root: Option.isSome(configured)
          ? configured.value
          : path.join(yield* mendHomeConfig, "keys"),
      };
    }),
  );
}

/**
 * A user's Mend key: ed25519, generated on this host, private half 0600 and
 * never copied anywhere — not into workspaces, not into the DB. One key per
 * Mend user, so the public half added to that user's git account acts as
 * them and nobody else on the same server. The public half is what the
 * UI/CLI hand out: "add this to your git account's SSH keys" (or, scoped to
 * one repository, as its deploy key).
 *
 * `userId` null means "whoever is the only user here": rows from before
 * sessions recorded an owner still resolve on a single-user install, and
 * refuse on a shared one rather than guess.
 */
export class MendKeys extends Context.Service<
  MendKeys,
  {
    /**
     * Generate the user's keypair if missing (first mend-key use), then describe it.
     * `label` is the key's comment — the account's email when the caller knows it, so the
     * public half reads as that person on the git host; a key born under an older label is
     * relabeled in place (same key material, same fingerprint).
     */
    readonly ensure: (
      userId: string | null,
      label?: string,
    ) => Effect.Effect<MendKeyInfo, KeygenError>;
    /** Describe the user's key without creating it; null when none was generated yet. */
    readonly read: (
      userId: string | null,
      label?: string,
    ) => Effect.Effect<MendKeyInfo | null, KeygenError>;
  }
>()("@mend/store/MendKeys") {
  static readonly layer: Layer.Layer<MendKeys, never, MendKeysConfig> = Layer.effect(
    MendKeys,
    Effect.gen(function* () {
      const config = yield* MendKeysConfig;
      const usersRoot = path.join(config.root, USERS_DIR);
      const legacyPrivateKeyPath = path.join(config.root, LEGACY_PRIVATE_KEY);

      const userDirs = async (): Promise<ReadonlyArray<string>> => {
        if (!(await pathExists(usersRoot))) return [];
        return (await fs.promises.readdir(usersRoot, { withFileTypes: true }))
          .filter((entry) => entry.isDirectory())
          .map((entry) => entry.name);
      };

      /** The user whose key an unowned op may use: the only one, else nobody. */
      const resolveOwner = Effect.fnUntraced(function* (userId: string | null) {
        if (userId !== null) return userId;
        const owners = yield* Effect.promise(userDirs);
        if (owners.length === 1 && owners[0] !== undefined) return owners[0];
        // A legacy server-wide key with no user dir yet: the first owner will claim it.
        if (
          owners.length === 0 &&
          (yield* Effect.promise(() => pathExists(legacyPrivateKeyPath)))
        ) {
          return LEGACY_OWNER;
        }
        return yield* new KeygenError({
          stderr:
            owners.length === 0
              ? "no Mend key exists yet — sign in and create one (mend keys init)"
              : "the Mend key is per user and this operation has no owner",
        });
      });

      const paths = (owner: string) => {
        const privateKeyPath =
          owner === LEGACY_OWNER
            ? legacyPrivateKeyPath
            : path.join(usersRoot, owner, LEGACY_PRIVATE_KEY);
        return { privateKeyPath, publicKeyPath: `${privateKeyPath}.pub` };
      };

      /**
       * The first user to ask claims the server-wide key of a pre-per-user
       * install, so the public key already on their git host keeps working.
       */
      const claimLegacy = (owner: string) =>
        keyFiles(async () => {
          if (owner === LEGACY_OWNER || !(await pathExists(legacyPrivateKeyPath))) return;
          if ((await userDirs()).length > 0) return;
          const { privateKeyPath, publicKeyPath } = paths(owner);
          await fs.promises.mkdir(path.dirname(privateKeyPath), { recursive: true, mode: 0o700 });
          await fs.promises.rename(legacyPrivateKeyPath, privateKeyPath);
          if (await pathExists(`${legacyPrivateKeyPath}.pub`)) {
            await fs.promises.rename(`${legacyPrivateKeyPath}.pub`, publicKeyPath);
          }
        });

      /**
       * Rewrite the comment in both halves (`ssh-keygen -c`) when it differs from the label the
       * caller knows the owner by. The key material and fingerprint stay; only the trailing
       * comment moves — so a pre-per-user key claimed by its owner, or one generated on the shim
       * path where only the id was known, reads as the account's email once a signed-in call
       * sees it. A failed relabel keeps the key usable under its old comment.
       */
      const relabel = Effect.fnUntraced(function* (owner: string, label: string) {
        const { privateKeyPath, publicKeyPath } = paths(owner);
        const current = yield* Effect.promise(() =>
          fs.promises.readFile(publicKeyPath, "utf8").catch(() => null),
        );
        if (current === null || keyComment(current) === label) return;
        yield* sshKeygen(["-q", "-c", "-C", label, "-P", "", "-f", privateKeyPath]).pipe(
          Effect.ignore({ log: "Warn", message: "git auth: ssh keygen failed; skipped" }),
        );
      });

      const describe = Effect.fnUntraced(function* (owner: string, label: string | undefined) {
        const { privateKeyPath, publicKeyPath } = paths(owner);
        // Re-pin 0600 on every use, not only at creation: a volume's group policy
        // (Kubernetes fsGroup adds g+rw to every file at pod start) or a copy
        // can loosen it, and ssh then refuses the key outright — "UNPROTECTED
        // PRIVATE KEY FILE" — which surfaced through the shim as a session that
        // could not fetch. The whole mode rests on this bit.
        yield* keyFiles(async () => {
          if (await pathExists(privateKeyPath)) await fs.promises.chmod(privateKeyPath, 0o600);
        });
        if (label !== undefined) yield* relabel(owner, label);
        const publicKey = yield* keyFiles(async () =>
          (await fs.promises.readFile(publicKeyPath, "utf8")).trimEnd(),
        );
        const fingerprint = yield* sshKeygen(["-lf", publicKeyPath]);
        return { publicKey, fingerprint, privateKeyPath };
      });

      const ensure = Effect.fnUntraced(function* (userId: string | null, label?: string) {
        const owner = yield* resolveOwner(userId);
        yield* claimLegacy(owner);
        const { privateKeyPath } = paths(owner);
        if (!(yield* Effect.promise(() => pathExists(privateKeyPath)))) {
          yield* keyFiles(() =>
            fs.promises.mkdir(path.dirname(privateKeyPath), { recursive: true, mode: 0o700 }),
          );
          // The shim path knows only the owner's id; every signed-in path passes the email.
          const comment = label ?? `mend@${os.hostname()}`;
          yield* sshKeygen(["-q", "-t", "ed25519", "-N", "", "-C", comment, "-f", privateKeyPath]);
          // ssh-keygen already writes 0600/0644; pin it anyway — the whole mode rests on this.
          yield* keyFiles(() => fs.promises.chmod(privateKeyPath, 0o600));
        }
        return yield* describe(owner, label);
      });

      const read = Effect.fnUntraced(function* (userId: string | null, label?: string) {
        const owner = yield* resolveOwner(userId).pipe(
          Effect.catchTag("KeygenError", () => Effect.succeed(null)),
        );
        if (owner === null) return null;
        yield* claimLegacy(owner);
        if (!(yield* Effect.promise(() => pathExists(paths(owner).publicKeyPath)))) return null;
        return yield* describe(owner, label);
      });

      return { ensure, read };
    }),
  );
}

/** The comment of an OpenSSH public key line (`<type> <base64> [comment]`), "" when none. */
export const keyComment = (publicKey: string): string =>
  publicKey.trim().split(/\s+/).slice(2).join(" ");

/** Subdirectory per user under the keys root. */
export const USERS_DIR = "users";
/** The pre-per-user key: one for the whole server, now claimed by its first user. */
const LEGACY_PRIVATE_KEY = "id_ed25519";

const sshKeygen = (args: ReadonlyArray<string>): Effect.Effect<string, KeygenError> =>
  Effect.callback((resume) => {
    const child = execFile("ssh-keygen", [...args], (error, stdout, stderr) => {
      if (error === null) {
        resume(Effect.succeed(stdout.replace(/\n$/, "")));
        return;
      }
      resume(new KeygenError({ stderr: (stderr === "" ? error.message : stderr).trim() }));
    });
    return Effect.sync(() => child.kill());
  });

/** Sentinel owner for the not-yet-claimed server-wide key. Never a real user id. */
const LEGACY_OWNER = "";

/**
 * The ssh command for a remote git operation under `mode`, as a
 * `GIT_SSH_COMMAND` value (sh-parsed by git). Every mode forces BatchMode: a
 * daemon has no terminal, so "hang on a prompt" becomes "fail with the reason
 * on stderr" — which the API layer turns readable via `describeGitRemoteFailure`.
 * accept-new trusts a first-contact host (the owner never gets a chance to
 * answer a host-key prompt on this machine) but still refuses a CHANGED key.
 * (The touch a hardware key demands in bridge mode happens on the CLIENT
 * machine — no prompt is ever needed here.)
 *
 * Mend chose the signer, so nothing of the server user's ssh setup may stand beside it:
 * `-F /dev/null` reads no ssh config at all, where an `IdentityFile` would be offered next to the
 * Mend key and an `IdentityAgent` would replace the bridge's socket. Everything the command needs
 * is on it as `-o` (the source policy appends its `HostName`/`HostKeyAlias` pin the same way);
 * known_hosts is ssh's default file, which no config is needed to read. A git host reached
 * through a `Host` alias or a `ProxyJump` in that config is reached by its real name instead.
 */
export const sshCommandFor = (mode: GitAuthMode, privateKeyPath: string | null): string => {
  if (mode === "mend-key" && privateKeyPath !== null) {
    // IdentitiesOnly pins the key even when an agent is running.
    return `ssh -F /dev/null -i '${privateKeyPath}' -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new -o BatchMode=yes`;
  }
  // Bridge: the bridged agent's identities are the point (SSH_AUTH_SOCK, set by remoteGitEnv).
  // IdentityFile=none keeps ssh from offering the server user's default key files beside them.
  return "ssh -F /dev/null -o IdentityFile=none -o StrictHostKeyChecking=accept-new -o BatchMode=yes";
};

/**
 * The ssh command for a remote op Mend resolved no signer for: an https remote, or a fetch that
 * runs without one. git still runs ssh if its config sends the URL over ssh (a
 * `url.<base>.insteadOf` rewrite the classification could not see), and then ssh must refuse —
 * never answer with the server process's own agent, default keys or ssh config, which are the
 * operator's, not the person's. `-F /dev/null` drops every config file (an `IdentityFile` there
 * would still be offered), `IdentityFile=none` the default keys, `IdentityAgent=none` the agent.
 */
export const NO_SIGNER_SSH_COMMAND =
  "ssh -F /dev/null -o IdentityFile=none -o IdentityAgent=none -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new -o BatchMode=yes";

/** The env of a remote git op with no signer: no prompt, and ssh that refuses (see above). */
export const noSignerGitEnv = (): Record<string, string> => ({
  GIT_TERMINAL_PROMPT: "0",
  GIT_SSH_COMMAND: NO_SIGNER_SSH_COMMAND,
  SSH_AUTH_SOCK: "",
});

/**
 * Env for every host-side remote git op: never prompt, ssh per `sshCommand`,
 * and for bridge mode the shared agent socket — the ONE place a signer is
 * chosen (`agentSocket` null means "whatever the environment already has").
 */
export const remoteGitEnv = (
  sshCommand: string,
  agentSocket: string | null = null,
): Record<string, string> => ({
  GIT_TERMINAL_PROMPT: "0",
  GIT_SSH_COMMAND: sshCommand,
  ...(agentSocket === null ? {} : { SSH_AUTH_SOCK: agentSocket }),
});

/**
 * ssh argv (options only — caller appends `-- host command`) for a workspace
 * git transport op resolved on the host: the same auth semantics as
 * `sshCommandFor`, as a vector because the host spawns ssh directly — no ssh config read either.
 * `SendEnv=GIT_PROTOCOL` lets protocol v2 negotiate through the tunnel.
 */
export const sshTransportArgs = (
  mode: GitAuthMode,
  privateKeyPath: string | null,
  port: number | null,
): ReadonlyArray<string> => [
  "-F",
  "/dev/null",
  ...(mode === "mend-key" && privateKeyPath !== null
    ? ["-i", privateKeyPath, "-o", "IdentitiesOnly=yes"]
    : ["-o", "IdentityFile=none"]),
  "-o",
  "StrictHostKeyChecking=accept-new",
  "-o",
  "BatchMode=yes",
  "-o",
  "SendEnv=GIT_PROTOCOL",
  ...(port === null ? [] : ["-p", String(port)]),
];

interface FailurePattern {
  readonly test: RegExp;
  readonly describe: (mode: GitAuthMode, match: RegExpMatchArray) => string;
}

const FAILURE_PATTERNS: ReadonlyArray<FailurePattern> = [
  {
    test: /Permission denied \(publickey|Permission denied, please try again|access denied|could not read Username|Authentication failed/i,
    describe: (mode) =>
      mode === "mend-key"
        ? "The remote refused the Mend key (permission denied). Add your Mend public key to your git account's SSH keys (or as a deploy key on this repository), then retry."
        : "The remote refused the connected signer's keys (permission denied). Check that the shared key is authorized on the git host — and that the agent you shared actually holds it (`ssh-add -l` on the sharing machine).",
  },
  {
    test: /Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED/i,
    // Every mode runs with accept-new, so only a CHANGED key can land here.
    describe: () =>
      "The remote's SSH host key changed since it was first trusted. Verify the server, remove the old entry from known_hosts, then retry.",
  },
  {
    test: /Could not resolve hostname ([^\s:]+)/i,
    describe: (_mode, match) => `Could not resolve the git host "${match[1] ?? ""}".`,
  },
  {
    test: /Connection refused/i,
    describe: () => "The git host refused the connection — is the server up and the port right?",
  },
  {
    test: /(Connection|Operation) timed out|Connection timed out during banner exchange/i,
    describe: () => "The connection to the git host timed out.",
  },
  {
    test: /(repository|project) (?:['"]?[^'"\n]*['"]? )?not found|does not appear to be a git repository|no such repository/i,
    describe: (mode) =>
      mode === "mend-key"
        ? "The remote reports no such repository — the path may be wrong, or the Mend key is not authorized for it."
        : "The remote reports no such repository — the path may be wrong, or this identity cannot see it.",
  },
];

/**
 * An HTTPS remote that wanted a credential: git asked for a username it may not prompt for, the
 * server answered 401/403, or (GitHub's answer to a private repository it will not name) "not
 * found". Over HTTPS no mode signs anything, so these never mean "your key was refused".
 */
const HTTPS_CREDENTIAL_FAILURE =
  /could not read (?:Username|Password) for '|Authentication failed for '|The requested URL returned error: 40[13]|repository '[^']*' not found|Repository not found/i;

/**
 * git's two lines when an HTTPS server answered a read's first request (the ref advertisement)
 * without a credential, then answered the next one (the POST that fetches) with a 401: git asks
 * for a username it may not prompt for, then finds the listing it had started reading cut off.
 * A private or missing repository is refused on the first request and prints the username line
 * alone. GitHub refuses reads this way now and then when they come without a credential (SLNT-1512).
 */
const USERNAME_ASKED = /could not read Username for '[^']*'/i;
const LISTING_CUT_OFF = /expected flush after ref listing/i;

/** Whether `stderr` is a read the server started answering and then refused (see above). */
export const refusedAfterRefListing = (stderr: string): boolean => {
  const asked = stderr.search(USERNAME_ASKED);
  return asked !== -1 && LISTING_CUT_OFF.test(stderr.slice(asked));
};

/**
 * A remote read, then, when the server refused it after it had started answering, the same read
 * once more over HTTP/1.1: on 4 Dec GitHub refused such reads from the Mend image's git over
 * HTTP/2 while it answered the same reads over HTTP/1.1 (SLNT-1446). `read` puts the config
 * arguments it is given before its git subcommand. A failed second try fails with the first try's
 * error, which says what GitHub did. Any other failure is not tried again.
 */
export const readOnceMoreOverHttp1 = <A, E, R>(
  read: (config: ReadonlyArray<string>) => Effect.Effect<A, E, R>,
  stderrOf: (error: E) => string,
): Effect.Effect<A, E, R> =>
  read([]).pipe(
    Effect.catchIf(
      (error) => refusedAfterRefListing(stderrOf(error)),
      (first) => read(["-c", "http.version=HTTP/1.1"]).pipe(Effect.mapError(() => first)),
    ),
  );

/**
 * Lines only ssh transport prints. A URL typed as https can still go out over ssh (a global
 * `url.<base>.insteadOf`), and then its failure is an ssh one, whatever the URL says.
 */
const SSH_TRANSPORT =
  /Permission denied \(publickey|Could not read from remote repository|Host key verification failed|^ssh: /im;

/** Hosts whose ssh user is `git` and whose ssh path is the https path: the ssh URL can be named. */
const SSH_SPELLED_HOSTS: ReadonlySet<string> = new Set([
  "github.com",
  "gitlab.com",
  "bitbucket.org",
  "codeberg.org",
]);

/**
 * The ssh URL of an https remote on a host that spells it `git@host:path.git`, or null when the
 * remote is not https on one of those hosts, on its default port.
 */
export const sshUrlOfHttpsRemote = (remote: string): string | null => {
  const location = gitRemoteLocation(remote);
  if (
    location === null ||
    location.scheme !== "https" ||
    !SSH_SPELLED_HOSTS.has(location.host) ||
    (location.port !== null && location.port !== 443)
  ) {
    return null;
  }
  const repoPath = new URL(remote).pathname.replace(/^\/+|\/+$/g, "").replace(/\.git$/, "");
  return repoPath.split("/").length < 2 ? null : `git@${location.host}:${repoPath}.git`;
};

/** What a remote git failure was doing, as far as the caller knows it. */
export interface GitRemoteFailureContext {
  /** The remote's URL: an HTTPS failure can then name the ssh URL that would work. */
  readonly remote?: string | null;
  /** The operation was a push: a public repository's clone needs no credential, its push does. */
  readonly push?: boolean;
}

const describeHttpsCredentialFailure = (
  mode: GitAuthMode,
  context: GitRemoteFailureContext,
): string => {
  const sshUrl =
    context.remote === undefined || context.remote === null
      ? null
      : sshUrlOfHttpsRemote(context.remote);
  const target = sshUrl === null ? "its ssh URL (git@host:owner/repo.git)" : sshUrl;
  const signer =
    mode === "mend-key"
      ? "Your Mend key signs ssh remotes only"
      : "Your shared agent (`mend keys share`) signs ssh remotes only";
  return context.push === true
    ? `Mend found no HTTPS credential for this remote: a public repository clones over HTTPS without one, but a push needs one. ${signer}: to land, adopt ${target} instead.`
    : `Mend found no HTTPS credential for this remote, so over HTTPS it reaches public repositories only; this one is private, or the URL is wrong. ${signer}: adopt ${target} instead.`;
};

/**
 * What a person reads first about a read the server started answering and then refused
 * ({@link refusedAfterRefListing}), and git's two lines as `observed`. The repository is there and
 * readable without a credential, so it never calls it private or the URL wrong. On GitHub it says
 * why; on another host the reason is unknown. Each caller adds its own way out after `said`.
 */
export const refusedAfterRefListingWords = (
  stderr: string,
  remote: string | null,
): { readonly said: string; readonly observed: string } => {
  const lines = stderr.split("\n").map((candidate) => candidate.trim());
  const asked = lines.find((candidate) => USERNAME_ASKED.test(candidate));
  const cutOff = lines.find((candidate) => LISTING_CUT_OFF.test(candidate));
  const host =
    (remote === null ? null : gitRemoteLocation(remote)?.host) ??
    (asked === undefined ? null : /for 'https?:\/\/([^/:']+)/i.exec(asked)?.[1]) ??
    null;
  const github = host === "github.com";
  return {
    said: [
      `${github ? "GitHub" : "The git host"} answered the start of this read, then refused the rest because Mend sent no credential.`,
      ...(github
        ? [
            "The repository is public. GitHub sometimes refuses reads without a credential for a while.",
          ]
        : []),
    ].join(" "),
    observed: [asked, cutOff].filter((line) => line !== undefined).join("; "),
  };
};

const describeRefusedAfterRefListing = (
  stderr: string,
  mode: GitAuthMode,
  context: GitRemoteFailureContext,
): string => {
  const remote = context.remote ?? null;
  const { said, observed } = refusedAfterRefListingWords(stderr, remote);
  const sshUrl = remote === null ? null : sshUrlOfHttpsRemote(remote);
  const target = sshUrl ?? "its ssh URL (git@host:owner/repo.git)";
  const signer = mode === "mend-key" ? "your Mend key" : "your shared agent (`mend keys share`)";
  return `${said} Try again in a few minutes, or adopt ${target}, which ${signer} signs. (observed: ${observed})`;
};

/**
 * Turn a remote git failure's stderr into a readable sentence, or null when
 * nothing matched (callers then surface the stderr verbatim — an unknown
 * failure must never be flattened into a wrong explanation). The matched
 * stderr line rides along as the observed evidence.
 */
export const describeGitRemoteFailure = (
  stderr: string,
  mode: GitAuthMode,
  context: GitRemoteFailureContext = {},
): string | null => {
  const scheme =
    context.remote === undefined || context.remote === null
      ? null
      : (gitRemoteLocation(context.remote)?.scheme ?? null);
  const overHttp =
    !SSH_TRANSPORT.test(stderr) &&
    (scheme === "https" || scheme === "http" || (scheme === null && /'https?:\/\//i.test(stderr)));
  if (overHttp && context.push !== true && refusedAfterRefListing(stderr)) {
    return describeRefusedAfterRefListing(stderr, mode, context);
  }
  if (overHttp && HTTPS_CREDENTIAL_FAILURE.test(stderr)) {
    const line = stderr
      .split("\n")
      .map((candidate) => candidate.trim())
      .find((candidate) => HTTPS_CREDENTIAL_FAILURE.test(candidate));
    const summary = describeHttpsCredentialFailure(mode, context);
    return line === undefined ? summary : `${summary} (observed: ${line})`;
  }
  for (const pattern of FAILURE_PATTERNS) {
    const match = stderr.match(pattern.test);
    if (match === null) continue;
    const line = stderr
      .split("\n")
      .map((candidate) => candidate.trim())
      .find((candidate) => candidate.match(pattern.test) !== null);
    const summary = pattern.describe(mode, match);
    return line === undefined ? summary : `${summary} (observed: ${line})`;
  }
  return null;
};
