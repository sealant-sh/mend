import type { Failure } from "#/api/client.ts";
import type { NetworkDraft, NetworkPolicy } from "#/api/generated.ts";

import { who } from "./people.ts";
import { day } from "./time.ts";
import { failureWords, sentence, type Words } from "./words.ts";

/**
 * A project's network policy in words (docs/blood-git-logins.md, 6): where its workspaces may
 * connect, how far a change has reached them, and an owner's change of it as a draft.
 */

export type NetworkHost = NonNullable<NetworkPolicy["hosts"]>[number];

export const modeWord = (mode: string): string => (mode === "restricted" ? "Restricted" : mode === "standard" ? "Standard" : sentence(mode));

/** What each mode lets a workspace reach, said the same in the page and in the change. */
export const modeSays = (mode: string): string =>
  mode === "restricted"
    ? "Only the hosts listed, and what every workspace keeps whatever the policy says: its agent's login, its Git logins, and the project's repositories, fetched."
    : "The public internet, never a private, metadata or host address.";

/** "port 443", "ports 443, 8443": a host listed with no port is reached on 443. */
export const portsWord = (ports: ReadonlyArray<number> | undefined): string => {
  const ps = ports === undefined || ports.length === 0 ? [443] : ports;
  return ps.length === 1 ? `port ${ps[0]}` : `ports ${ps.join(", ")}`;
};

/** A listed host's limits after its name: its ports, and the paths it is limited to. */
export const hostLimits = (h: NetworkHost): string => {
  const paths = h.paths ?? [];
  return paths.length === 0 ? portsWord(h.ports) : `${portsWord(h.ports)}, only ${paths.join(", ")}`;
};

const count = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/** How far the policy has reached the project's workspaces, a sentence each. */
export const reachWords = (p: NetworkPolicy): ReadonlyArray<string> => {
  const workspaces = p.workspaces ?? 0;
  const asleep = p.asleep ?? 0;
  const out = [workspaces === 0 ? "No workspace of it runs now." : `On it now: ${p.current ?? 0} of ${count(workspaces, "running workspace", "running workspaces")}.`];
  if (asleep > 0) out.push(`${count(asleep, "session", "sessions")} asleep: ${asleep === 1 ? "it starts" : "each starts"} on it.`);
  if (p.more === true) out.push("More of its sessions are on machines than were counted.");
  return out;
};

/** When it last changed, and by whom when they are still in the organization: "31 Dec 2026, by Ada Lovelace (ada)". */
export const changedWords = (p: NetworkPolicy, members: ReadonlyArray<{ readonly person: string; readonly name: string; readonly login?: string }>): string => {
  if (p.revision === 0 || (p.changed_at ?? "") === "") return "Never: it's the Standard every project starts with.";
  const by = members.find((m) => m.person === p.changed_by);
  return by === undefined ? day(p.changed_at ?? "") : `${day(p.changed_at ?? "")}, by ${who(by)}`;
};

/** Some running workspace isn't on it yet: the page reads it again soon. */
export const settling = (p: NetworkPolicy | undefined): boolean => p !== undefined && (p.current ?? 0) < (p.workspaces ?? 0);

/** What choosing Standard loses of a Restricted policy saved with hosts: they aren't kept. */
export const droppedWords = (saved: NetworkPolicy, mode: string): string | null => {
  const n = (saved.hosts ?? []).length;
  if (mode !== "standard" || saved.mode !== "restricted" || n === 0) return null;
  return `Its ${n === 1 ? "1 host isn't" : `${n} hosts aren't`} kept: Restricted would start from an empty list.`;
};

/** A host as the change's form holds it: the words typed, read only when it is saved. */
export interface HostRow {
  readonly host: string;
  readonly ports: string;
  readonly paths: string;
}

export const rowsOf = (p: NetworkPolicy): ReadonlyArray<HostRow> =>
  (p.hosts ?? []).map((h) => ({ host: h.host, ports: (h.ports ?? []).join(", "), paths: (h.paths ?? []).join(", ") }));

const pieces = (text: string): ReadonlyArray<string> => text.split(/[\s,]+/).filter((s) => s !== "");

/** What the form says, as the server takes it; or the row and field that can't be read, and why. */
export type Drafted = { readonly ok: true; readonly draft: NetworkDraft } | { readonly ok: false; readonly row: number; readonly field: "host" | "ports"; readonly words: string };

/**
 * The change the form holds, at the revision it was read at. A row left empty is no host. The
 * host's own rules (lowercase, no wildcard, canonical paths) are the server's, said in its words.
 */
export const drafted = (mode: string, rows: ReadonlyArray<HostRow>, revision: number): Drafted => {
  if (mode !== "restricted") return { ok: true, draft: { mode, hosts: [], revision } };
  const hosts: Array<NonNullable<NetworkDraft["hosts"]>[number]> = [];
  for (const [i, r] of rows.entries()) {
    const host = r.host.trim();
    const ports = pieces(r.ports);
    const paths = pieces(r.paths);
    if (host === "") {
      if (ports.length === 0 && paths.length === 0) continue;
      return { ok: false, row: i, field: "host", words: "Name the host, or remove the row." };
    }
    const bad = ports.find((p) => !/^\d+$/.test(p) || Number(p) < 1 || Number(p) > 65535);
    if (bad !== undefined) return { ok: false, row: i, field: "ports", words: `${bad} isn't a port: ports are numbers from 1 to 65535, with commas between.` };
    hosts.push({ host, ...(ports.length === 0 ? {} : { ports: ports.map(Number) }), ...(paths.length === 0 ? {} : { paths }) });
  }
  return { ok: true, draft: { mode, hosts, revision } };
};

/** A refused change, and whether reading the policy again is the way on. */
export type NetworkRefusal = Words & { readonly stale: boolean };

export const networkRefusal = (f: Failure): NetworkRefusal => {
  if (f.kind === "refused") {
    switch (f.code) {
      case "stale":
        return { title: "Someone changed the policy while you were changing it.", detail: "Nothing of yours was saved. Read it again, and decide again.", stale: true };
      case "invalid":
        // The proxy's own rules name their list ("allow: …"), which a person never sees.
        return { title: "The policy wasn't saved.", detail: sentence(f.message.replace(/^allow: /, "")), stale: false };
      case "forbidden":
        return { title: "Only the organization's owners change it, signed in with their password.", detail: sentence(f.message), stale: false };
    }
  }
  return { ...failureWords(f, "Saving the policy"), stale: false };
};
