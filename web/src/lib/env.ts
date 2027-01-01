import type { Failure } from "#/api/client.ts";
import type { EnvDraft, ProjectEnv } from "#/api/generated.ts";

import { headerShown } from "./brokered.ts";
import { failureWords, sentence, type Words } from "./words.ts";

/**
 * A project's variables and secrets in the console (docs/blood-project-env.md, "As built"): the
 * server's rules, as `pkg/projectenv` has them, kept here so a name is said wrong as it is typed
 * and a `.env` file is read into a plan before anything is sent. The server decides again: what it
 * refuses is said in its words.
 */

export type EnvEntry = NonNullable<ProjectEnv["variables"]>[number];
export type EnvChange = EnvDraft["changes"][number];

export const NAME_MAX = 128;
export const VALUE_MAX = 32_768;

const WORKSPACE_NAMES = ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "TERM", "LANG", "PWD", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY", "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS", "REQUESTS_CA_BUNDLE", "PIP_CERT"];
const WORKSPACE_PREFIXES = ["GIT_CONFIG_", "LD_", "LC_"];
const AGENT_PREFIXES = ["ANTHROPIC_", "CLAUDE_", "OPENAI_", "CODEX_"];
const AGENT_NAMES = ["AWS_BEARER_TOKEN_BEDROCK"];
const SECRET_MARKERS = ["TOKEN", "SECRET", "PASSWORD", "PASSWD", "CREDENTIAL", "APIKEY"];

const SHELL_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** The words of a name the agents read, with a way that works (`projectenv.agent_words`). */
export const agentWords = (name: string): string =>
  `${name} is read by the agent itself, which would use it in place of its own login for every session of the project: save it as MYAPP_${name}, and start your app with ${name}="$MYAPP_${name}" in front of its command`;

/** Why `name` is no name a project may hold, in a person's words: "" when it may (`projectenv.name_problem`). */
export const nameProblem = (name: string): string => {
  if (name === "") return "a name is needed";
  if (new TextEncoder().encode(name).length > NAME_MAX) return `a name is at most ${NAME_MAX} bytes`;
  if (!/^[A-Za-z_]/.test(name)) return "that is no name a shell takes: a name starts with a letter or _";
  if (!SHELL_NAME.test(name)) return "that is no name a shell takes: letters, digits and _ only";
  const up = name.toUpperCase();
  if (up.startsWith("MEND_")) return "names beginning with MEND_ are Mend's own";
  if (WORKSPACE_NAMES.includes(up)) return `${name} is set by Mend for the workspace to work`;
  const prefix = WORKSPACE_PREFIXES.find((p) => up.startsWith(p));
  if (prefix !== undefined) return `names beginning with ${prefix} are set by Mend for the workspace to work`;
  if (AGENT_PREFIXES.some((p) => up.startsWith(p)) || AGENT_NAMES.includes(up)) return agentWords(name);
  return "";
};

/** Why `value` is no value an entry may hold: "" when it may. */
export const valueProblem = (value: string): string => {
  if (value.includes("\u0000")) return "a value may not hold a NUL byte";
  if (new TextEncoder().encode(value).length > VALUE_MAX) return "a value is at most 32 KiB";
  return "";
};

/** Whether a `.env` file's `name` looks like a secret's, as the CLI routes it (`projectenv.looks_secret`). */
export const looksSecret = (name: string): boolean => {
  const up = name.toUpperCase();
  return SECRET_MARKERS.some((m) => up.includes(m)) || up === "KEY" || up.endsWith("_KEY");
};

const SCHEME_CHAR = /[A-Za-z0-9+.-]/;

/**
 * What login a URL in `value` holds, in a person's words, or "" for none (`projectenv.url_credential`).
 * A password: `scheme://user:pass@host` or `scheme://:pass@host`, percent-encoded or not, and one
 * with a `/`, `?` or `#` in it that was not encoded (`postgres://app:pa/ss@host/db`: what follows
 * the last colon before the cut is no port, and an @ comes after). A token, as the user, for http
 * and https, where any user part is a credential. When in doubt it is a login.
 */
export const urlCredential = (value: string): "" | "a password" | "a token" => {
  let from = 0;
  for (;;) {
    const at = value.indexOf("://", from);
    if (at < 0) return "";
    from = at + 3;
    let start = at;
    while (start > 0 && SCHEME_CHAR.test(value[start - 1] ?? "")) start -= 1;
    const scheme = value.slice(start, at).toUpperCase();
    // The authority: to the first /, ? or #, or the end of this word.
    let end = from;
    while (end < value.length && !"/?# \t".includes(value[end] ?? "")) end += 1;
    const authority = value.slice(from, end);
    const sign = authority.lastIndexOf("@");
    if (sign >= 0) {
      const user = authority.slice(0, sign);
      const colon = user.indexOf(":");
      if (colon >= 0 && colon + 1 < user.length) return "a password";
      if ((scheme === "HTTP" || scheme === "HTTPS") && user !== "") return "a token";
      continue;
    }
    // No @ before the cut: a password holding a /, ? or #, when what follows the last colon is no
    // port and an @ comes later in this word.
    const colon = authority.lastIndexOf(":");
    if (colon < 0 || /^[0-9]*$/.test(authority.slice(colon + 1))) continue;
    let wordEnd = end;
    while (wordEnd < value.length && value[wordEnd] !== " " && value[wordEnd] !== "\t") wordEnd += 1;
    if (value.slice(end, wordEnd).includes("@")) return "a password";
  }
};

/** Whether `value` holds a URL with a login in it (`projectenv.url_password`). */
export const urlPassword = (value: string): boolean => urlCredential(value) !== "";

/** Why `mend env load` routes `name` with `value` to the secrets: "" for a variable (`projectenv.secret_why`). */
export const secretWhy = (name: string, value: string): string => {
  if (looksSecret(name)) return "its name looks like a secret's";
  const login = urlCredential(value);
  return login === "" ? "" : `its value is a URL with ${login} in it`;
};

/** The name a refusal of `name` suggests in its place: `MYAPP_<name>` for a name the agents read, else "". */
export const renameOf = (name: string): string => (nameProblem(name) === agentWords(name) ? `MYAPP_${name}` : "");

/** Whether a line that is not read stopped the reading: a quote never closed, after which nothing was read. */
export const stopsReading = (u: Unread): boolean => u.why.endsWith("nothing after it is read");

/** Whether `value` holds what many tools would expand (`$NAME`, `${NAME}`): stored as it stands. */
export const expands = (value: string): boolean => /\$[{A-Za-z_]/.test(value);

export interface DotenvEntry {
  readonly name: string;
  readonly value: string;
  readonly line: number;
}
export interface Unread {
  readonly line: number;
  readonly why: string;
}

/** Where the quote `v` begins with closes, past its escapes in double quotes; -1 while it does not. */
const closeOf = (v: string): number => {
  const q = v[0];
  for (let i = 1; i < v.length; i += 1) {
    if (q === '"' && v[i] === "\\") {
      i += 1;
      continue;
    }
    if (v[i] === q) return i;
  }
  return -1;
};

const nameSyntax = (name: string): string => (name === "" ? "no name before the =" : SHELL_NAME.test(name) ? "" : "the name before the = isn't one a shell takes");

const ESCAPES: Readonly<Record<string, string>> = { n: "\n", r: "\r", t: "\t", '"': '"', "\\": "\\" };

const valueOf = (v: string): { ok: true; value: string } | { ok: false; why: string } => {
  if (v === "" || v.startsWith("#")) return { ok: true, value: "" };
  const q = v[0];
  if (q === "'" || q === '"') {
    const e = closeOf(v);
    if (e < 0) return { ok: false, why: `a ${q} that is not closed` };
    const rest = v.slice(e + 1).trim();
    if (rest !== "" && !rest.startsWith("#")) return { ok: false, why: `something after the closing ${q}` };
    const inner = v.slice(1, e);
    if (q === "'") return { ok: true, value: inner };
    let out = "";
    for (let i = 0; i < inner.length; i += 1) {
      const c = inner[i] ?? "";
      if (c === "\\" && i + 1 < inner.length) {
        const n = inner[i + 1] ?? "";
        out += ESCAPES[n] ?? `\\${n}`;
        i += 1;
        continue;
      }
      out += c;
    }
    return { ok: true, value: out };
  }
  const hash = v.indexOf(" #");
  return { ok: true, value: hash < 0 ? v : v.slice(0, hash).trim() };
};

/**
 * A `.env` file read as entries, as `projectenv.parse_dotenv` reads it: `NAME=value` and `export
 * NAME=value`; a value in double quotes (with `\n`, `\r`, `\t`, `\"` and `\\`; any other escape
 * keeps its backslash), in single quotes, or bare (with a ` #` comment taken off). A quoted value
 * runs to its closing quote across lines, as a PEM key is written. A later entry of a name replaces
 * an earlier one. A quote that never closes is said once, at its first line, and nothing after it
 * is read. What a line that is not read holds is never in what it says.
 */
export const parseDotenv = (text: string): { readonly entries: ReadonlyArray<DotenvEntry>; readonly unread: ReadonlyArray<Unread> } => {
  let entries: DotenvEntry[] = [];
  const unread: Unread[] = [];
  const lines = text.split("\n");
  let i = 0;
  while (i < lines.length) {
    const n = i + 1;
    const line = (lines[i] ?? "").trim();
    i += 1;
    if (line === "" || line.startsWith("#")) continue;
    const body = line.startsWith("export ") ? line.slice(7).trim() : line;
    const eq = body.indexOf("=");
    if (eq < 0) {
      unread.push({ line: n, why: "no = on it" });
      continue;
    }
    const name = body.slice(0, eq).trim();
    const why = nameSyntax(name);
    if (why !== "") {
      unread.push({ line: n, why });
      continue;
    }
    let v = body.slice(eq + 1).trim();
    if (v.startsWith('"') || v.startsWith("'")) {
      while (closeOf(v) < 0 && i < lines.length) {
        v += `\n${(lines[i] ?? "").replace(/\r$/, "")}`;
        i += 1;
      }
      if (closeOf(v) < 0) {
        unread.push({ line: n, why: `a ${v[0]} that is not closed: nothing after it is read` });
        return { entries, unread };
      }
    }
    const value = valueOf(v);
    if (value.ok) {
      entries = [...entries.filter((e) => e.name !== name), { name, value: value.value, line: n }];
    } else unread.push({ line: n, why: value.why });
  }
  return { entries, unread };
};

type Lane = "variable" | "secret";

/** One entry of a file, as the import will store it, or why it can't. */
export interface Planned {
  readonly name: string;
  readonly value: string;
  readonly line: number;
  readonly lane: Lane;
  /** Why the file's entry goes to the secrets unless the person says otherwise: "" for a variable. */
  readonly routed: string;
  /** Why it can't be stored, in words: "" when it can. */
  readonly refused: string;
  /** The name the refusal suggests it be stored under instead, when that name can be: "" for none. */
  readonly rename: string;
  /** Whether it can be answered by moving the variable of its name to the secrets (`move`). */
  readonly moves: boolean;
  /** Whether it can be answered by keeping it the variable it is now: only our guess sent it to the secrets. */
  readonly keeps: boolean;
}

const heldIn = (now: ProjectEnv | undefined, name: string): Lane | null =>
  (now?.variables ?? []).some((v) => v.name === name) ? "variable" : (now?.secrets ?? []).some((s) => s.name === name) ? "secret" : null;

/** Why an entry of `lane` can't be stored under `name`: "" when it can. */
const faultOf = (now: ProjectEnv | undefined, name: string, value: string, lane: Lane): string => {
  const held = heldIn(now, name);
  const kept = lane === "secret" && now !== undefined && now.keeps_secrets !== true ? "this server keeps no secrets, so it can't be saved as one" : "";
  return nameProblem(name) || valueProblem(value) || kept || (held !== null && held !== lane ? `${name} is a ${held} now: remove it first, or make this a ${held} too` : "");
};

/**
 * A `.env` file's plan against what the project holds now: each entry's lane (to the secrets when
 * its name looks like a secret's or its value is a URL with a login in it, as `mend env load` routes
 * it; `lanes` holds the person's own choices), why one can't be stored (a name the project may not
 * hold, a value too long, a name in the other lane now, a secret on a server that keeps none), and
 * the name its refusal suggests in its place, when that one can be stored.
 */
export const planOf = (entries: ReadonlyArray<DotenvEntry>, now: ProjectEnv | undefined, lanes: Readonly<Record<string, Lane>>): ReadonlyArray<Planned> =>
  entries.map((e) => {
    // A secret now that only the guess would send to the variables stays a secret, and nothing is asked.
    const routed = secretWhy(e.name, e.value) || (heldIn(now, e.name) === "secret" ? "it is one now" : "");
    const lane = lanes[e.name] ?? (routed === "" ? "variable" : "secret");
    const refused = faultOf(now, e.name, e.value, lane);
    const other = renameOf(e.name);
    const rename = other !== "" && !entries.some((x) => x.name === other) && faultOf(now, other, e.value, lane) === "" ? other : "";
    // A secret over a variable of its name: the one change moves it, as nothing else is wrong with it.
    const moves = lane === "secret" && heldIn(now, e.name) === "variable" && nameProblem(e.name) === "" && valueProblem(e.value) === "" && now?.keeps_secrets === true;
    return { name: e.name, value: e.value, line: e.line, lane, routed, refused: sentence(moves ? `${e.name} is a variable now, which everyone who sees the project reads` : refused), rename: refused === "" ? "" : rename, moves: refused !== "" && moves, keeps: refused !== "" && moves && routed !== "" && lanes[e.name] === undefined };
  });

/**
 * What the person said of a refused entry: leave it out, store it under the name its refusal
 * suggests, move the variable of its name to the secrets, or keep it the variable it is (which makes
 * it a variable in the plan, and so no longer refused).
 */
export type Answer = "out" | "rename" | "move" | "keep";

/** What an import stores once the person has answered, and what still needs an answer. */
export interface Settled {
  readonly changes: ReadonlyArray<EnvChange>;
  /** Entries and lines the person left out. */
  readonly leftOut: number;
  /** Refused entries and lines not read that have no answer yet: nothing is saved while any has none. */
  readonly unanswered: number;
  /** A quote never closed: nothing after it was read, so the file can't be saved as it stands. */
  readonly stopped: boolean;
}

// A secret goes with no delivery: the server keeps how one is delivered now, so an import never
// makes a Brokered secret Direct, and a name new to the secrets is Direct.
const changeOf = (name: string, p: Planned, move = false): EnvChange =>
  p.lane === "secret" ? { name, lane: "secret", value: p.value, ...(move ? { move: true } : {}) } : { name, lane: "variable", value: p.value };

/**
 * A plan with the person's answers: each entry that can be stored, in its lane (a secret Direct);
 * each refused one as they answered it; each line not read left out only if they said so. Nothing is
 * ever left out without an answer.
 */
export const settle = (plan: ReadonlyArray<Planned>, answers: Readonly<Record<string, Answer>>, unread: ReadonlyArray<Unread>, linesOut: Readonly<Record<number, boolean>>): Settled => {
  const changes: EnvChange[] = [];
  let leftOut = 0;
  let unanswered = 0;
  for (const p of plan) {
    const a = answers[p.name];
    if (p.refused === "") changes.push(changeOf(p.name, p));
    else if (a === "out") leftOut += 1;
    else if (a === "rename" && p.rename !== "") changes.push(changeOf(p.rename, p));
    else if (a === "move" && p.moves) changes.push(changeOf(p.name, p, true));
    else unanswered += 1;
  }
  let stopped = false;
  for (const u of unread) {
    if (stopsReading(u)) stopped = true;
    else if (linesOut[u.line] === true) leftOut += 1;
    else unanswered += 1;
  }
  return { changes, leftOut, unanswered, stopped };
};

/** Where a Brokered secret goes, in the words `mend env` uses (`reach_text`). */
export const reachWords = (e: EnvEntry): string => {
  const ports = e.ports ?? [];
  const on = ports.length === 0 || (ports.length === 1 && ports[0] === 443) ? "" : ` on port ${ports.join(", ")}`;
  const methods = (e.methods ?? []).length === 0 ? "any method" : (e.methods ?? []).join(", ");
  const paths = (e.paths ?? []).length === 0 ? "any path" : `paths ${(e.paths ?? []).join(", ")}`;
  return `in the ${headerShown(e.header ?? "")} header to ${(e.hosts ?? []).join(", ")}${on}, for ${methods} and ${paths}`;
};

/** How a secret reaches the workspace, in words: a Brokered one as `mend env` says it, with each
 * host the project's policy does not reach now. */
export const deliveryWords = (e: EnvEntry): string => {
  if (e.delivery !== "brokered") return "Direct: in the environment of the agent and what it runs.";
  const gone = (e.unreached ?? []).length === 0 ? "" : ` The project's network policy does not reach ${(e.unreached ?? []).join(", ")} now, so the proxy sends it nowhere there.`;
  return `Brokered, as ${e.placeholder ?? ""}, ${reachWords(e)}.${gone}`;
};

/** A refusal of a change, in words: the server's own, which name every change at fault. */
export const envRefusal = (f: Failure): Words & { readonly stale: boolean } => {
  if (f.kind === "refused") {
    switch (f.code) {
      case "stale":
        return { title: "Someone changed them while you were.", detail: "Nothing of yours was saved. Read them again, and decide again.", stale: true };
      case "invalid":
      case "other_lane":
      case "absent":
      case "refused":
      case "over":
        return { title: "Nothing was changed.", detail: sentence(f.message.replace(/^nothing was changed[.:]\s*/i, "")), stale: false };
      case "no_logins":
        return { title: "This server keeps no secrets.", detail: "Its operator starts it with --store-key-file, whose master key seals them. Variables work as they are.", stale: false };
      case "forbidden":
        return { title: "Only the project's creator, or an owner of the organization, changes them.", detail: sentence(f.message), stale: false };
    }
  }
  return { ...failureWords(f, "Saving them"), stale: false };
};
