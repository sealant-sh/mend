import { createHash } from "node:crypto";

/** The providers a person-layout home holds logins for (matching Sealant's `home-credentials.ts`). */
export type HomeCredentialProvider =
  | "claude"
  | "codex"
  | "github"
  | "antigravity"
  | "pi"
  | "opencode";

export type MergedLoginProvider = "pi" | "opencode";
type HomeFileCredentialProvider = "claude" | "codex" | "github" | "antigravity";

export const HOME_CREDENTIAL_FILES: Readonly<Record<HomeCredentialProvider, string>> = {
  claude: ".claude/.credentials.json",
  codex: ".codex/auth.json",
  github: ".config/gh/hosts.yml",
  antigravity: ".gemini/antigravity-cli/antigravity-oauth-token",
  pi: ".pi/agent/auth.json",
  opencode: ".local/share/opencode/auth.json",
};

const HOME_MERGED_LOGINS: Readonly<Record<MergedLoginProvider, string>> = {
  pi: "openai-codex",
  opencode: "openai",
};

const COPY_REFRESH_TOKEN = "sealant-copy-cannot-refresh";
const CLAUDE_KEY_DIR = ".sealant/keys";
const HOME_STATE_DIR = "/run/sealant-homes";
const FIXED_SYSTEM_PATH =
  "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/nix/var/nix/profiles/default/bin";
const HOME_PATTERN = /^(\/[A-Za-z0-9._-]+)+$/;
const GENERATION_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;
const FIRST_LOGIN_FD = 3;

const MERGED_LOGIN_PROGRAM_EXIT = { outside: 3, unusable: 4, personalLoginKept: 5 } as const;

export const HOME_SCRIPT_EXIT = {
  linkOnTheWay: 73,
  missing: 74,
  shortPayload: 75,
  fenced: 76,
  noLock: 77,
  busy: 78,
  untrusted: 79,
  cannotDrop: 80,
  noNode: 81,
  piLoginUnusable: 82,
  opencodeLoginUnusable: 83,
  piLoginOutside: 84,
  opencodeLoginOutside: 85,
  claudeLoginUnusable: 86,
  codexLoginUnusable: 87,
  githubLoginUnusable: 88,
  claudeKeyUnusable: 89,
  antigravityLoginUnusable: 94,
} as const;

const KEPT_LOGINS_BASE = 90;
const KEPT_LOGIN_BITS: Readonly<Record<MergedLoginProvider, number>> = { pi: 1, opencode: 2 };

const FILE_EXITS: Readonly<Record<HomeFileCredentialProvider, number>> = {
  claude: HOME_SCRIPT_EXIT.claudeLoginUnusable,
  codex: HOME_SCRIPT_EXIT.codexLoginUnusable,
  github: HOME_SCRIPT_EXIT.githubLoginUnusable,
  antigravity: HOME_SCRIPT_EXIT.antigravityLoginUnusable,
};

const MERGED_EXITS: Readonly<
  Record<MergedLoginProvider, { readonly unusable: number; readonly outside: number }>
> = {
  pi: { unusable: HOME_SCRIPT_EXIT.piLoginUnusable, outside: HOME_SCRIPT_EXIT.piLoginOutside },
  opencode: {
    unusable: HOME_SCRIPT_EXIT.opencodeLoginUnusable,
    outside: HOME_SCRIPT_EXIT.opencodeLoginOutside,
  },
};

const MERGED_LOGIN_PROGRAM = [
  `const fs=require("fs"),path=require("path"),[file,key,home,mode]=process.argv.slice(1),C=${JSON.stringify(COPY_REFRESH_TOKEN)},put=mode==="put";`,
  `let entry;if(put){try{entry=JSON.parse(Buffer.from(fs.readFileSync(0,"utf8").trim(),"base64").toString("utf8"))}catch{process.exit(${String(MERGED_LOGIN_PROGRAM_EXIT.unusable)})}}`,
  `function resolve(p){for(let i=0;i<40;i++){let st;try{st=fs.lstatSync(p)}catch(e){if(e.code!=="ENOENT")throw e;return path.join(fs.realpathSync(path.dirname(p)),path.basename(p))}`,
  `if(!st.isSymbolicLink())return fs.realpathSync(p);p=path.resolve(fs.realpathSync(path.dirname(p)),fs.readlinkSync(p))}throw new Error("too many links")}`,
  `let real;try{real=resolve(file)}catch{process.exit(put?${String(MERGED_LOGIN_PROGRAM_EXIT.unusable)}:0)}`,
  `if(process.env.root!=="1"&&(!real.startsWith(home+"/")||real.startsWith("/workspace/")))process.exit(put?${String(MERGED_LOGIN_PROGRAM_EXIT.outside)}:0);`,
  `const F=fs.constants;let fd;try{fd=fs.openSync(real,F.O_RDWR|F.O_NOFOLLOW|(put?F.O_CREAT:0),0o600)}catch{process.exit(put?${String(MERGED_LOGIN_PROGRAM_EXIT.unusable)}:0)}`,
  `const st=fs.fstatSync(fd);if(!st.isFile())process.exit(put?${String(MERGED_LOGIN_PROGRAM_EXIT.unusable)}:0);if(put&&st.nlink>1)process.exit(${String(MERGED_LOGIN_PROGRAM_EXIT.outside)});`,
  `let raw=fs.readFileSync(fd,"utf8"),v;if(raw.trim()==="")v={};else{try{v=JSON.parse(raw)}catch{process.exit(put?${String(MERGED_LOGIN_PROGRAM_EXIT.personalLoginKept)}:0)}}`,
  `if(v===null||typeof v!=="object"||Array.isArray(v))process.exit(put?${String(MERGED_LOGIN_PROGRAM_EXIT.personalLoginKept)}:0);`,
  `const prior=v[key],copy=prior!==null&&typeof prior==="object"&&prior.refresh===C;`,
  `if(put){if(prior!==undefined&&!copy)process.exit(${String(MERGED_LOGIN_PROGRAM_EXIT.personalLoginKept)});v[key]=entry}else{if(!copy)process.exit(0);delete v[key]}`,
  `const out=Buffer.from(JSON.stringify(v,null,2));fs.ftruncateSync(fd,0);fs.writeSync(fd,out,0,out.length,0);fs.fchmodSync(fd,0o600);fs.closeSync(fd)`,
].join("");

export const isHomeCredentialProvider = (value: unknown): value is HomeCredentialProvider =>
  typeof value === "string" && value in HOME_CREDENTIAL_FILES;

const isMergedLogin = (provider: HomeCredentialProvider): provider is MergedLoginProvider =>
  provider === "pi" || provider === "opencode";

const isFileProvider = (provider: HomeCredentialProvider): provider is HomeFileCredentialProvider =>
  !isMergedLogin(provider);

/** Whether an exit code from `buildLaunchHomeCredentialScript` indicates success (including kept personal logins). */
export const isHomeScriptSuccessExit = (exitCode: number): boolean =>
  exitCode === 0 || (exitCode >= KEPT_LOGINS_BASE + 1 && exitCode <= KEPT_LOGINS_BASE + 3);

export const homePathProblem = (home: string): string | undefined => {
  if (!HOME_PATTERN.test(home)) {
    return "A home is an absolute path of letters, digits, '.', '_', '-' and '/'.";
  }
  const segments = home.split("/").slice(1);
  if (segments.some((segment) => segment === "." || segment === "..")) {
    return "A home is a normalised path, with no '.' or '..' segment.";
  }
  if (segments[0] === "workspace") {
    return "A home is never under /workspace: everything there is saved with the workspace.";
  }
  return undefined;
};

export const homeStateKey = (home: string): string =>
  createHash("sha256").update(home, "utf8").digest("hex").slice(0, 32);

const quote = (value: string): string => `'${value}'`;

const parentsOf = (file: string): ReadonlyArray<string> => {
  const segments = file.split("/").slice(0, -1);
  return segments.map((_, index) => segments.slice(0, index + 1).join("/"));
};

const readPayload = (index: number): string =>
  `unset p${String(index)}; IFS= read -r p${String(index)} || [ -n "$p${String(index)}" ] || exit ${String(HOME_SCRIPT_EXIT.shortPayload)}`;

/**
 * Build the exact launch-time home credential injection script matching Sealant's
 * `buildHomeCredentialScript` (`fence: { kind: "take", generation }`, `token: "0"`,
 * `createWithOwner: { uid, gid }`). Reads one base64 line per provider directly from stdin
 * (never double-decoding, never placing credentials in argv or env).
 */
export const buildLaunchHomeCredentialScript = (input: {
  readonly home: string;
  readonly uid: number;
  readonly gid: number;
  readonly generation: string;
  readonly providers: ReadonlyArray<HomeCredentialProvider>;
  readonly stateDir?: string;
  readonly parentOwnerUid?: number;
  readonly skel?: string;
  readonly ownerPath?: string;
}): string => {
  const problem = homePathProblem(input.home);
  if (problem !== undefined) {
    throw new Error(`Refusing to write credentials into '${input.home}': ${problem}`);
  }
  if (!GENERATION_PATTERN.test(input.generation)) {
    throw new Error("A home's generation is 8 to 64 letters, digits, '_' or '-'.");
  }
  if (
    !Number.isInteger(input.uid) ||
    input.uid < 0 ||
    !Number.isInteger(input.gid) ||
    input.gid < 0
  ) {
    throw new Error("A home's owner is a non-negative integer uid and gid.");
  }
  const home = input.home;
  const key = homeStateKey(home);
  const stateDir = input.stateDir ?? HOME_STATE_DIR;
  if (!HOME_PATTERN.test(stateDir)) {
    throw new Error(`Invalid home state directory '${stateDir}'.`);
  }
  const skel = input.skel ?? "/etc/skel";
  if (!HOME_PATTERN.test(skel)) {
    throw new Error(`Invalid skeleton directory '${skel}'.`);
  }
  const parentOwner = input.parentOwnerUid ?? 0;
  const ownerPath = input.ownerPath ?? FIXED_SYSTEM_PATH;
  const payloads = input.providers.map((_, index) => index);

  const lines: Array<string> = ["set -eu", "umask 077", `home=${quote(home)}`, "token=0"];
  lines.push(...payloads.map(readPayload));

  // No link on the way to the home.
  lines.push("p=");
  for (const segment of home.split("/").slice(1)) {
    lines.push(
      `p="$p/${segment}"; if [ -L "$p" ]; then exit ${String(HOME_SCRIPT_EXIT.linkOnTheWay)}; fi`,
    );
  }

  // Acquire the home lock and validate parent ownership.
  lines.push(
    `command -v flock >/dev/null 2>&1 || exit ${String(HOME_SCRIPT_EXIT.noLock)}`,
    `command -v setpriv >/dev/null 2>&1 || exit ${String(HOME_SCRIPT_EXIT.noLock)}`,
    `st=${quote(stateDir)}; (umask 022; mkdir -p "$st"); chmod 700 "$st"`,
    `m="$st/${key}.generation"`,
    `hw="$st/${key}.hw"`,
    `exec 9>"$st/${key}.lock"`,
    `flock -w 10 9 || exit ${String(HOME_SCRIPT_EXIT.busy)}`,
    "seed=",
    `trusted_parent() { par=$(dirname "$home"); [ -d "$par" ] && [ ! -L "$par" ] || exit ${String(HOME_SCRIPT_EXIT.untrusted)}; po=$(stat -c %u "$par"); pm=$(stat -c %a "$par"); [ "$po" = ${String(parentOwner)} ] || exit ${String(HOME_SCRIPT_EXIT.untrusted)}; if [ $(( 0$pm & 022 )) -ne 0 ] && [ $(( 0$pm & 01000 )) -eq 0 ]; then exit ${String(HOME_SCRIPT_EXIT.untrusted)}; fi; }`,
    `if [ ! -e "$home" ] && [ ! -L "$home" ]; then (umask 022; mkdir -p "$(dirname "$home")"); trusted_parent; mkdir -m 700 "$home"; chown -h ${String(input.uid)}:${String(input.gid)} "$home"; seed=1; fi`,
    `if [ -L "$home" ] || [ ! -d "$home" ]; then exit ${String(HOME_SCRIPT_EXIT.missing)}; fi`,
    "trusted_parent",
    `uid=$(stat -c %u "$home"); gid=$(stat -c %g "$home")`,
    `if [ "$uid" = 0 ] && [ "$home" != /root ]; then exit ${String(HOME_SCRIPT_EXIT.untrusted)}; fi`,
    `held=; if [ -f "$m" ]; then held=$(cat "$m"); fi`,
    `mark=0; if [ -e "$hw" ]; then mark=$(cat "$hw"); case "$mark" in ''|*[!0-9]*) exit ${String(HOME_SCRIPT_EXIT.fenced)} ;; esac; fi`,
    `if [ "$token" -lt "$mark" ]; then if [ "$held" = ${quote(input.generation)} ]; then exit 0; fi; exit ${String(HOME_SCRIPT_EXIT.fenced)}; fi`,
    `if [ -n "$held" ] && [ "$held" != ${quote(input.generation)} ]; then exit ${String(HOME_SCRIPT_EXIT.fenced)}; fi`,
    `if [ "$(id -u)" = 0 ]; then g=--clear-groups; else g=--keep-groups; fi`,
    `if [ "$uid" != 0 ]; then env -i PATH=${ownerPath} setpriv --reuid="$uid" --regid="$gid" "$g" true || exit ${String(HOME_SCRIPT_EXIT.cannotDrop)}; fi`,
    `hn=0; env -i PATH=${ownerPath} sh -c 'command -v node' >/dev/null 2>&1 && hn=1`,
    ...(input.providers.some(isMergedLogin)
      ? [`[ "$hn" = 1 ] || exit ${String(HOME_SCRIPT_EXIT.noNode)}`]
      : []),
    `printf '%s' "$token" > "$hw.tmp"; mv -f "$hw.tmp" "$hw"`,
    `printf '%s' ${quote(input.generation)} > "$m.tmp"; mv -f "$m.tmp" "$m"`,
  );

  const inner: Array<string> = ["set -eu", "umask 077", `home=${quote(home)}`];
  inner.push(...payloads.map(readPayload), "exec </dev/null");
  if (input.providers.some(isMergedLogin)) {
    inner.push(`m=${quote(MERGED_LOGIN_PROGRAM)}`, `[ "$uid" = 0 ] && rt=1 || rt=0`);
  }
  inner.push(
    `if [ -n "$seed" ] && [ -d ${quote(skel)} ]; then cp -a ${quote(skel)}/. "$home"/; chmod 700 "$home"; fi`,
  );

  const directories = new Set<string>();
  for (const directory of input.providers
    .filter(isFileProvider)
    .flatMap((provider) => parentsOf(HOME_CREDENTIAL_FILES[provider]))) {
    directories.add(directory);
  }
  for (const directory of [...directories].toSorted()) {
    inner.push(
      `d="$home/${directory}"; if [ -L "$d" ] && [ "$uid" != 0 ]; then t=$(readlink -f "$d" || true); case "$t" in "$home"/*) [ -d "$t" ] || exit ${String(HOME_SCRIPT_EXIT.linkOnTheWay)} ;; *) exit ${String(HOME_SCRIPT_EXIT.linkOnTheWay)} ;; esac; fi`,
    );
  }

  const keyParent = parentsOf(`${CLAUDE_KEY_DIR}/`);
  inner.push(
    "kl=0",
    ...keyParent.map(
      (directory) =>
        `if [ -L "$home/${directory}" ] || { [ -e "$home/${directory}" ] && [ ! -d "$home/${directory}" ]; }; then kl=1; fi`,
    ),
    `if [ "$kl" = 0 ]; then rm -rf "$home/${CLAUDE_KEY_DIR}"; fi`,
  );

  for (const directory of new Set(
    input.providers.flatMap((provider) => parentsOf(HOME_CREDENTIAL_FILES[provider])),
  )) {
    inner.push(
      `if [ ! -e "$home/${directory}" ] && [ ! -L "$home/${directory}" ]; then mkdir -m 700 "$home/${directory}"; fi`,
    );
  }

  const files = input.providers.flatMap((provider, index) =>
    isFileProvider(provider)
      ? [{ path: HOME_CREDENTIAL_FILES[provider], exit: FILE_EXITS[provider], index }]
      : [],
  );
  if (files.length > 0) {
    inner.push("made=", `refuse() { for f in $made; do rm -f "$f"; done; exit "$1"; }`);
  }
  files.forEach(({ path: relPath, exit }, slot) => {
    const fd = FIRST_LOGIN_FD + slot;
    inner.push(
      `f="$home/${relPath}"`,
      `if [ -L "$f" ]; then rm -f "$f"; fi`,
      `if [ ! -e "$f" ]; then made="$made $f"; fi`,
      `command exec ${String(fd)}<>"$f" || refuse ${String(exit)}`,
      `[ -f "/proc/$$/fd/${String(fd)}" ] && [ "$(stat -L -c %h "/proc/$$/fd/${String(fd)}")" = 1 ] || refuse ${String(exit)}`,
    );
  });
  files.forEach(({ index }, slot) => {
    const fd = FIRST_LOGIN_FD + slot;
    inner.push(
      `base64 -d <<SEALANT_LOGIN >"/proc/$$/fd/${String(fd)}"`,
      `$p${String(index)}`,
      "SEALANT_LOGIN",
      `chmod 600 "/proc/$$/fd/${String(fd)}"`,
      `exec ${String(fd)}>&-`,
    );
  });

  inner.push("kept=0");
  input.providers.forEach((provider, index) => {
    if (!isMergedLogin(provider)) return;
    const exits = MERGED_EXITS[provider];
    inner.push(
      `c=0; root="$rt" node -e "$m" "$home/${HOME_CREDENTIAL_FILES[provider]}" ${HOME_MERGED_LOGINS[provider]} "$home" put <<SEALANT_LOGIN || c=$?`,
      `$p${String(index)}`,
      "SEALANT_LOGIN",
      `case "$c" in 0) ;; ${String(MERGED_LOGIN_PROGRAM_EXIT.personalLoginKept)}) kept=$((kept + ${String(KEPT_LOGIN_BITS[provider])})) ;; ${String(MERGED_LOGIN_PROGRAM_EXIT.outside)}) exit ${String(exits.outside)} ;; *) exit ${String(exits.unusable)} ;; esac`,
    );
  });
  inner.push(`if [ "$kept" != 0 ]; then exit $((${String(KEPT_LOGINS_BASE)} + kept)); fi`);

  const environment = [
    `PATH=${ownerPath}`,
    `TMPDIR="$home"`,
    `seed="$seed"`,
    `uid="$uid"`,
    `hn="$hn"`,
  ].join(" ");
  lines.push(
    `inner=${quote(inner.join("\n").replaceAll("'", "'\\''"))}`,
    `own() { if [ "$uid" = 0 ]; then env -i ${environment} sh -c "$inner"; else env -i ${environment} setpriv --reuid="$uid" --regid="$gid" "$g" sh -c "$inner"; fi; }`,
    `TMPDIR="$st"`,
  );
  if (payloads.length === 0) {
    lines.push("own </dev/null");
  } else {
    lines.push(
      "own <<SEALANT_LOGINS",
      ...payloads.map((index) => `$p${String(index)}`),
      "SEALANT_LOGINS",
    );
  }
  return lines.join("\n");
};
