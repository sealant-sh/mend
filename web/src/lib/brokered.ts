import type { NetworkPolicy } from "#/api/generated.ts";

import type { EnvEntry } from "./env.ts";

/**
 * A secret kept from the agent (Brokered, docs/blood-project-env.md): where it goes, as the server
 * keeps it and as `pkg/projectenv` compares it, so the form says as it is typed what the server
 * would say after. The server decides again: what it refuses is said in its words.
 */

/** Where a secret goes: into the workspace, or to `header` on `hosts` and `ports`, with `methods` and `paths` (any when none). */
export interface Reach {
  readonly brokered: boolean;
  readonly header: string;
  readonly hosts: ReadonlyArray<string>;
  readonly ports: ReadonlyArray<number>;
  readonly methods: ReadonlyArray<string>;
  readonly paths: ReadonlyArray<string>;
}

export const DIRECT: Reach = { brokered: false, header: "", hosts: [], ports: [], methods: [], paths: [] };

/** The header a stand-in goes in unless the person names another. */
export const DEFAULT_HEADER = "Authorization";

const uniq = (xs: ReadonlyArray<string>): ReadonlyArray<string> => [...new Set(xs)];

/** `r` as the server keeps a rule: header and hosts lower-case, methods upper-case, 443 when no port. */
export const normalized = (r: Reach): Reach =>
  r.brokered
    ? { brokered: true, header: r.header.trim().toLowerCase(), hosts: uniq(r.hosts.map((h) => h.trim().toLowerCase()).filter((h) => h !== "")), ports: r.ports.length === 0 ? [443] : [...new Set(r.ports)], methods: uniq(r.methods.map((m) => m.trim().toUpperCase()).filter((m) => m !== "")), paths: uniq(r.paths.map((p) => p.trim()).filter((p) => p !== "")) }
    : DIRECT;

/** Where secret `e` goes now. */
export const reachOf = (e: EnvEntry): Reach =>
  e.delivery === "brokered" ? normalized({ brokered: true, header: e.header ?? "", hosts: e.hosts ?? [], ports: e.ports ?? [], methods: e.methods ?? [], paths: e.paths ?? [] }) : DIRECT;

/** Whether `next` lets nothing `old` refuses: each of its items among `old`'s, and `old`'s empty list (any) never narrowed from, nor widened to. */
const narrows = (old: ReadonlyArray<string>, next: ReadonlyArray<string>): boolean => old.length === 0 || (next.length > 0 && next.every((x) => old.includes(x)));

const widened = (old: ReadonlyArray<string>, next: ReadonlyArray<string>): string => (narrows(old, next) ? "" : next.length === 0 ? "*" : (next.find((x) => !old.includes(x)) ?? ""));

/**
 * Why changing where a secret goes from `old` to `next` needs its value given again, so nobody sends
 * on a value they don't know: "" when it only narrows where the value goes (`projectenv.value_needed`,
 * held to the same cases, `pkg/projectenv/testdata/reach.json`). Both normalized.
 */
export const valueNeeded = (old: Reach, next: Reach): string => {
  if (!next.brokered) return old.brokered ? "making it Direct puts its value in the workspace" : "";
  if (!old.brokered) return "";
  if (next.header !== old.header) return `it would go in another header, ${next.header}`;
  for (const h of next.hosts) if (!old.hosts.includes(h)) return `it would go to another host, ${h}`;
  for (const p of next.ports) if (!old.ports.includes(p)) return `it would go on another port, ${p}`;
  const m = widened(old.methods, next.methods);
  if (m !== "") return next.methods.length === 0 ? `it would go with any method, not only ${old.methods.join(", ")}` : `it would go with another method, ${m}`;
  const p = widened(old.paths, next.paths);
  if (p !== "") return next.paths.length === 0 ? `it would go to any path, not only ${old.paths.join(", ")}` : `it would go to another path, ${p}`;
  return "";
};

/** Whether two places a secret goes are the same, once normalized. */
export const sameReach = (a: Reach, b: Reach): boolean => JSON.stringify(normalized(a)) === JSON.stringify(normalized(b));

/** A header's name as a person reads it, each part between hyphens capitalised (`projectenv.header_shown`). */
export const headerShown = (h: string): string =>
  h
    .split("-")
    .map((p) => (p === "" ? "" : `${p.charAt(0).toUpperCase()}${p.slice(1)}`))
    .join("-");

/**
 * Hosts as typed: a web address pasted whole (`https://api.stripe.com/v1/charges`) gives its host,
 * and says so; its path never becomes a limit by itself.
 */
export const hostsOf = (text: string): { readonly hosts: ReadonlyArray<string>; readonly taken: ReadonlyArray<string> } => {
  const hosts: string[] = [];
  const taken: string[] = [];
  for (const x of listOf(text)) {
    if (!x.includes("/") && !x.includes(":")) {
      hosts.push(x);
      continue;
    }
    let host = "";
    try {
      host = new URL(x.includes("://") ? x : `https://${x}`).hostname;
    } catch {
      host = "";
    }
    if (host === "") hosts.push(x);
    else {
      hosts.push(host);
      taken.push(host);
    }
  }
  return { hosts, taken };
};

/** A list a person types: by commas, spaces or new lines. */
export const listOf = (text: string): ReadonlyArray<string> =>
  text
    .split(/[\s,]+/)
    .map((x) => x.trim())
    .filter((x) => x !== "");

/** Ports as typed, or why one isn't a port. */
export const portsOf = (text: string): { readonly ports: ReadonlyArray<number>; readonly wrong: string } => {
  const ports: number[] = [];
  for (const x of listOf(text)) {
    const n = Number(x);
    if (!/^\d+$/.test(x) || n < 1 || n > 65_535) return { ports: [], wrong: `${x} isn't a port: a port is a number from 1 to 65535` };
    ports.push(n);
  }
  return { ports, wrong: "" };
};

const HOSTNAME = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9]$/i;
const TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const FRAMING = ["host", "content-length", "transfer-encoding", "connection", "upgrade", "te", "trailer", "proxy-authorization", "keep-alive"];

/** Why the rule a person typed can't be kept, as the proxy's check would refuse it (`egress.brokered_rule`): "" when it can. */
export const ruleProblem = (r: Reach): string => {
  if (!r.brokered) return "";
  if (r.header === "") return "a header is needed: the one your app sends the key in, such as Authorization";
  if (!TOKEN.test(r.header)) return `${r.header} isn't a header's name: letters, digits and - only`;
  if (FRAMING.includes(r.header.toLowerCase())) return `${r.header} frames or routes a request: a secret can't go in it`;
  if (r.hosts.length === 0) return "a host is needed: the API this key is for, such as api.stripe.com";
  if (r.hosts.length > 16) return "a secret goes to at most 16 hosts";
  for (const h of r.hosts) {
    if (h.includes("*")) return `${h}: a host is an exact name, with no wildcard`;
    if (/^[\d.]+$/.test(h) || h.includes(":")) return `${h}: a host is a name, never an address`;
    if (!HOSTNAME.test(h)) return `${h} isn't a host's name, such as api.stripe.com`;
  }
  for (const m of r.methods) if (!TOKEN.test(m)) return `${m} isn't a method, such as GET or POST`;
  for (const p of r.paths) if (!p.startsWith("/")) return `${p}: a path starts with /, such as /v1/`;
  return "";
};

/**
 * A stand-in's value as it is checked and sent: one final line break (`\n` or `\r\n`) taken off, and
 * nothing else, as `mend env set` takes a secret from standard input (`secret_value`). A key copied
 * from a terminal or a dashboard often brings one, which the dots would hide. A Direct secret's value
 * is kept exactly as given: a PEM file's last newline matters.
 */
export const standInValue = (value: string): string => (value.endsWith("\r\n") ? value.slice(0, -2) : value.endsWith("\n") ? value.slice(0, -1) : value);

/** Why `value` can't be kept from the agent (`egress.brokered_value_problem`, said as it is typed, after `standInValue`): "" when it can. */
export const standInValueProblem = (typed: string): string => {
  const value = standInValue(typed);
  const bytes = new TextEncoder().encode(value).length;
  if (value === "") return "";
  if (bytes < 8) return "a value kept from the agent is at least 8 bytes";
  if (bytes > 8192) return "a value kept from the agent is at most 8,192 bytes: it goes in one header";
  // oxlint-disable-next-line no-control-regex -- a control byte is what is looked for
  if (/[\u0000-\u001f\u007f]/.test(value)) return "a value kept from the agent is one line: it goes in one header";
  return "";
};

/** Whether a secret's name looks like an API key's or a token's, for which a stand-in is worth saying. */
export const looksLikeKey = (name: string): boolean => /(^|_)(API_?KEY|ACCESS_?KEY|SECRET_?KEY|TOKEN|PAT)$/i.test(name.trim());

/** How an app sends the stand-in: after Bearer in Authorization, as the whole value in any other header. */
export const sendsAs = (header: string, name: string): string => {
  const h = header.trim() === "" ? DEFAULT_HEADER : header.trim();
  const shown = headerShown(h);
  return h.toLowerCase() === "authorization" ? `${shown}: Bearer $${name === "" ? "NAME" : name}` : `${shown}: $${name === "" ? "NAME" : name}`;
};

const words = (xs: ReadonlyArray<string>): string => (xs.length <= 1 ? (xs[0] ?? "") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);

/** Where the value will go, in one sentence, as `mend env` says it. */
export const goesSentence = (r: Reach, placeholder = ""): string => {
  const n = normalized(r);
  const as = placeholder === "" ? "As mend_sec_… (made when it's saved)" : `As ${placeholder}`;
  const header = headerShown(r.header.trim() === "" ? DEFAULT_HEADER : r.header.trim());
  const ports = n.ports.length === 1 ? `port ${n.ports[0]}` : `ports ${words(n.ports.map(String))}`;
  const methods = n.methods.length === 0 ? "any method" : words(n.methods);
  const paths = n.paths.length === 0 ? "any path" : `paths under ${words(n.paths)}`;
  return `${as}, in the ${header} header to ${n.hosts.length === 0 ? "the hosts you name" : words(n.hosts)}, on ${ports}, for ${methods} and ${paths}.`;
};

/** Each of `r`'s hosts the project's network policy doesn't reach on every one of its ports (`projectenv.unreached`). */
export const unreachedBy = (r: Reach, policy: NetworkPolicy | undefined): ReadonlyArray<string> => {
  const n = normalized(r);
  if (!n.brokered || policy === undefined || policy.mode !== "restricted") return [];
  return n.hosts.filter((h) => {
    const rule = (policy.hosts ?? []).find((x) => x.host.toLowerCase() === h);
    if (rule === undefined) return true;
    const allowed = (rule.ports ?? []).length === 0 ? [443] : (rule.ports ?? []);
    return n.ports.some((p) => !allowed.includes(p));
  });
};
