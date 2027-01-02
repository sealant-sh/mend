import type { EventData, EventKind } from "#/api/generated.ts";

import { sentence } from "./words.ts";

/**
 * A session's conversation, folded from its record (`GET /sessions/{id}/events`, docs/blood-api.md
 * "Events"), one event at a time, in order: each turn's prompt, the agent's reply as text and items
 * in the order they came, its requests and their answers, how it ended; and between turns, what
 * else happened to the session, in the server's words. Pure: the page draws from it, and a test
 * reads it.
 */

export type ItemKind = "message" | "reasoning" | "command" | "file_change" | "tool_call" | "plan" | "other";

export interface Item {
  readonly id: string;
  /** As the server says it; a newer word is kept, and shown as `other` is. */
  readonly kind: string;
  readonly done: boolean;
  readonly agentType: string;
  readonly title: string;
  readonly text: string;
  readonly failed: boolean;
  readonly cut: boolean;
}

export type Question = NonNullable<EventData["turn.request"]["request"]["questions"]>[number];

/** What a `publish` request asks (docs/blood-git-logins.md, 8): the branch, where, under whose login, and the change. */
export type PublishAsk = NonNullable<EventData["turn.request"]["request"]["publish"]>;

/** How a landing ended (`landing.ended`): `pushed`, `nothing`, `refused`, `declined` or `failed`, and why in words. */
export interface Landed {
  readonly state: string;
  readonly reason: string;
}

export interface Request {
  readonly id: string;
  readonly ask: string;
  readonly kind: string;
  readonly title: string;
  readonly reason: string;
  readonly questions: ReadonlyArray<Question>;
  readonly deadline: string;
  /** For kind `publish`, and only then: what an accept publishes, exactly. */
  readonly publish: PublishAsk | null;
  /** The answer the server took: from the owner, or its own when no one answered in time. */
  readonly answer: EventData["turn.answer"] | null;
  /** Whether the answer reached the agent, once the node says. */
  readonly delivered: boolean | null;
  /** The agent no longer waits for an answer, and why. */
  readonly closed: string | null;
}

/** What the agent said in a turn, in order: a run of text, or an item (by id). */
export type Part = { readonly kind: "text"; readonly text: string } | { readonly kind: "item"; readonly id: string } | { readonly kind: "request"; readonly id: string };

export type Phase = "queued" | "running" | "stopping" | "settled";

export interface Turn {
  readonly id: string;
  readonly ordinal: number;
  readonly prompt: string;
  readonly phase: Phase;
  /** `completed`, `failed`, `interrupted`, or a newer server's word, once settled. */
  readonly outcome: string;
  readonly reason: string;
  readonly parts: ReadonlyArray<Part>;
  readonly items: ReadonlyMap<string, Item>;
  readonly requests: ReadonlyMap<string, Request>;
  readonly usage: EventData["turn.usage"]["usage"] | null;
  /** The step its start is in (`turn.step`), in the server's words, until the agent says anything: "" for none. */
  readonly step: string;
  /** What its prompt chose it to run on, "" each for the agent's default. */
  readonly model: string;
  readonly effort: string;
  /** What it runs on as the agent says it, "" until it says; `ranEffort` "" where it never does. */
  readonly ranModel: string;
  readonly ranEffort: string;
}

/** Something that happened to the session between turns, in words a person reads. */
export interface Note {
  readonly seq: number;
  readonly kind: EventKind;
  readonly words: string;
  /** Worth a person's attention (a stop, a refusal, work not saved), not only a fact. */
  readonly tone: "plain" | "warning";
  /** A command that helps, shown on a line of its own to copy whole; "" for none. */
  readonly command: string;
  /** The landing it says the end of, if any: an agent's, whose card says it already, isn't said again. */
  readonly landing?: string;
}

export type Entry = { readonly kind: "turn"; readonly id: string } | { readonly kind: "note"; readonly note: Note };

export interface Conversation {
  readonly entries: ReadonlyArray<Entry>;
  readonly turns: ReadonlyMap<string, Turn>;
  /** The words the session waits with now, and the turn that waits, or null when nothing waits. */
  readonly waiting: { readonly words: string; readonly turn: string } | null;
  /** The last event folded: the stream follows on from it. */
  readonly lastSeq: number;
  /** The machine the session's last workspace was placed on: a placement elsewhere is a move. */
  readonly node: string | null;
  /**
   * The first placement this conversation saw with no machine before it (a page that starts later
   * doesn't know the last one): `prepend` says the move when the earlier page's machine was another.
   */
  readonly firstPlaced: { readonly seq: number; readonly node: string; readonly machine: string; readonly at: number } | null;
  /**
   * Events of turns this conversation doesn't hold yet: a page that starts at a later turn's first
   * event meets the end of an earlier turn, which went on after it. They are put in place when the
   * earlier turns are read (`prepend`).
   */
  readonly orphans: ReadonlyArray<SessionEvent>;
  /** The number of the last event of a landing or a pull request: what shows them is read again when it moves. */
  readonly landingSeq: number;
  /** How each landing ended, by its id: what an ask to publish shows once its push is over. */
  readonly landed: ReadonlyMap<string, Landed>;
  /** The number of the last event of a save or a workspace: what shows the saves is read again when it moves. */
  readonly savesSeq: number;
}

export const EMPTY: Conversation = { entries: [], turns: new Map(), waiting: null, lastSeq: 0, node: null, firstPlaced: null, orphans: [], landingSeq: 0, savesSeq: 0, landed: new Map() };

/** An event as the stream gives it: its sequence number, its kind, its data (checked to read). */
export type SessionEvent = { [K in EventKind]: { readonly seq: number; readonly kind: K; readonly data: EventData[K] } }[EventKind];

const withTurn = (c: Conversation, id: string, change: (t: Turn) => Turn): Conversation => {
  const t = c.turns.get(id);
  if (t === undefined) return c;
  const turns = new Map(c.turns);
  turns.set(id, change(t));
  return { ...c, turns };
};

const note = (c: Conversation, seq: number, kind: EventKind, words: string, tone: Note["tone"] = "plain", command = ""): Conversation =>
  words === "" ? c : { ...c, entries: [...c.entries, { kind: "note", note: { seq, kind, words, tone, command } }] };

/**
 * Why an agent's landing was declined, as a clause: the server's reason says it and what it came to
 * ("The person declined: nothing was pushed or opened."), and the note says what came of it itself.
 * The person's own no reads only that it was declined.
 */
const declinedWhy = (reason: string): string => {
  const head = (reason.trim().split(": ")[0] ?? "").replace(/\.$/, "");
  if (head === "" || /^the person declined$/i.test(head)) return "it was declined";
  return /^[A-Z][a-z]/.test(head) ? head.charAt(0).toLowerCase() + head.slice(1) : head;
};

const landingWords = (state: string, branch: string, reason: string): string => {
  switch (state) {
    case "pushed":
      return `Landed on ${branch}.`;
    case "partial":
      return reason === "" ? `Partially landed on ${branch}.` : `Partially landed on ${branch}: ${sentence(reason)}`;
    case "nothing":
      return `Nothing new to land on ${branch}.`;
    case "declined":
      // The agent asked to push it, and the answer was no, or none came in time, or its turn ended first.
      return `Nothing was pushed to ${branch}: ${declinedWhy(reason)}.`;
    default:
      return reason === "" ? `The landing on ${branch} ended: ${state}.` : sentence(reason);
  }
};

/** A move to another machine, by its name, never its id: an older event, or a machine with none, names none. */
const movedWords = (machine: string): string => (machine === "" ? "It moved to another machine." : `It moved to another machine, ${machine}.`);

/** What became of a pull request on GitHub, or a merge request on GitLab, in words; its link waits for the landings' own view. */
const pullWords = (forge: string, state: string, n: number | undefined, head: string, base: string, reason: string, repositoryName = ""): string => {
  const gitlab = forge === "gitlab";
  const baseWhich = n === undefined || n === 0 ? (gitlab ? "The merge request" : "The pull request") : gitlab ? `Merge request !${n}` : `Pull request #${n}`;
  const which = repositoryName === "" ? baseWhich : `${baseWhich} in ${repositoryName}`;
  switch (state) {
    case "open":
      return `${which} is open: ${head} into ${base === "" ? "the default branch" : base}.`;
    case "merging":
      return `Merging ${which.charAt(0).toLowerCase()}${which.slice(1)}.`;
    case "merged":
      return `${which} was merged.`;
    case "closed":
      return `${which} was closed without merging.`;
    default:
      return reason === "" ? `${which} ended: ${state}.` : sentence(reason);
  }
};

/** `name` without a `[...]` suffix Claude Code puts on some names (`sonnet[1m]`). */
const bare = (name: string): string => name.replace(/\[[^\]]*\]$/, "");

/**
 * Whether model `asked` is the one that ran: the same name, or an alias that names it (`sonnet` for
 * `claude-sonnet-5-6`), or the agent's default. A reroute to another model (`gpt-5.4` to
 * `gpt-5.4-safe`) is not.
 */
export const namesModel = (asked: string, ran: string): boolean => {
  const a = bare(asked);
  const r = bare(ran);
  return a === "" || a === "default" || a === r || r.split(/[-_./:]/).includes(a);
};

type Ran = Pick<Turn, "model" | "effort" | "ranModel" | "ranEffort">;

/**
 * What a turn ran on, in words: on the first turn that says it, and when it differs from the turn
 * before; what its prompt asked for only when that isn't what ran (a reroute, another effort),
 * never for an alias the agent resolved. "" otherwise.
 */
export const modelWords = (t: Ran, before?: Ran): string => {
  if (t.ranModel === "") return "";
  const effort = t.ranEffort !== "" ? t.ranEffort : t.effort;
  const priorEffort = before === undefined ? "" : before.ranEffort !== "" ? before.ranEffort : before.effort;
  const changed = before === undefined || before.ranModel !== t.ranModel || priorEffort !== effort;
  const otherModel = !namesModel(t.model, t.ranModel);
  const otherEffort = t.effort !== "" && t.ranEffort !== "" && t.effort !== t.ranEffort;
  if (!changed && !otherModel && !otherEffort) return "";
  const ran = effort === "" ? `Ran on ${t.ranModel}.` : `Ran on ${t.ranModel}, ${effort} effort.`;
  if (!otherModel && !otherEffort) return ran;
  const asked = [otherModel ? t.model : "", otherEffort ? `${t.effort} effort` : ""].filter((w) => w !== "").join(", ");
  return `${ran} Asked for ${asked}.`;
};

/** The conversation after event `e`. An event already folded (a stream that follows on) changes nothing. */
export const fold = (c: Conversation, e: SessionEvent): Conversation => {
  if (e.seq <= c.lastSeq) return c;
  const next = foldOne(c, e);
  return { ...next, lastSeq: e.seq };
};

/** The turn an event of a turn is of: every `turn.*` kind but `turn.queued`, which makes it. */
const turnOf = (e: SessionEvent): string | null => (e.kind.startsWith("turn.") && e.kind !== "turn.queued" ? (e.data as { readonly turn_id: string }).turn_id : null);

const foldOne = (c: Conversation, e: SessionEvent): Conversation => {
  const of = turnOf(e);
  if (of !== null && !c.turns.has(of)) return { ...c, orphans: [...c.orphans, e] };
  switch (e.kind) {
    case "turn.queued": {
      if (c.turns.has(e.data.turn_id)) return c;
      const turn: Turn = { id: e.data.turn_id, ordinal: e.data.ordinal, prompt: e.data.prompt, phase: "queued", outcome: "", reason: "", parts: [], items: new Map(), requests: new Map(), usage: null, model: e.data.model ?? "", effort: e.data.effort ?? "", ranModel: "", ranEffort: "", step: "" };
      const turns = new Map(c.turns);
      turns.set(turn.id, turn);
      return { ...c, turns, entries: [...c.entries, { kind: "turn", id: turn.id }] };
    }
    case "turn.running": {
      const ran = withTurn(c, e.data.turn_id, (t) => (t.phase === "queued" ? { ...t, phase: "running" } : t));
      return ran.waiting?.turn === e.data.turn_id ? { ...ran, waiting: null } : ran;
    }
    case "turn.step":
      // For showing only: once the agent says anything, its start is over.
      return withTurn(c, e.data.turn_id, (t) => (t.phase === "settled" || t.parts.length > 0 ? t : { ...t, step: e.data.words }));
    case "turn.stopping":
      return withTurn(c, e.data.turn_id, (t) => (t.phase === "settled" ? t : { ...t, phase: "stopping" }));
    case "turn.settled": {
      const settled = withTurn(c, e.data.turn_id, (t) => ({ ...t, phase: "settled", outcome: e.data.outcome, reason: e.data.reason ?? "" }));
      return settled.waiting?.turn === e.data.turn_id ? { ...settled, waiting: null } : settled;
    }
    case "turn.text":
      return withTurn(c, e.data.turn_id, (t) => {
        const last = t.parts.at(-1);
        const parts = last?.kind === "text" ? [...t.parts.slice(0, -1), { kind: "text" as const, text: last.text + e.data.text }] : [...t.parts, { kind: "text" as const, text: e.data.text }];
        return { ...t, parts };
      });
    case "turn.item":
      return withTurn(c, e.data.turn_id, (t) => {
        const i = e.data.item;
        const item: Item = { id: i.id, kind: i.kind, done: i.status === "finished", agentType: i.agent_type ?? "", title: i.title ?? "", text: i.text ?? "", failed: i.failed ?? false, cut: i.cut ?? false };
        const items = new Map(t.items);
        const seen = items.has(i.id);
        items.set(i.id, item);
        return { ...t, items, parts: seen ? t.parts : [...t.parts, { kind: "item", id: i.id }] };
      });
    case "turn.usage":
      return withTurn(c, e.data.turn_id, (t) => ({ ...t, usage: e.data.usage }));
    case "turn.model":
      return withTurn(c, e.data.turn_id, (t) => ({ ...t, model: e.data.model ?? t.model, effort: e.data.effort ?? t.effort, ranModel: e.data.ran_model, ranEffort: e.data.ran_effort ?? "" }));
    case "turn.request":
      return withTurn(c, e.data.turn_id, (t) => {
        const r = e.data.request;
        if (t.requests.has(r.id)) return t;
        const requests = new Map(t.requests);
        requests.set(r.id, { id: r.id, ask: r.ask, kind: r.kind, title: r.title, reason: r.reason ?? "", questions: r.questions ?? [], deadline: r.deadline ?? "", publish: r.kind === "publish" ? (r.publish ?? null) : null, answer: null, delivered: null, closed: null });
        return { ...t, requests, parts: [...t.parts, { kind: "request", id: r.id }] };
      });
    case "turn.answer":
      return withRequest(c, e.data.turn_id, e.data.request_id, (r) => ({ ...r, answer: e.data }));
    case "turn.answered":
      return e.data.request_id === undefined ? c : withRequest(c, e.data.turn_id, e.data.request_id, (r) => ({ ...r, delivered: e.data.delivered }));
    case "turn.request_closed":
      return e.data.request_id === undefined ? c : withRequest(c, e.data.turn_id, e.data.request_id, (r) => ({ ...r, closed: e.data.reason ?? "" }));
    case "session.waiting":
      return { ...c, waiting: { words: sentence(e.data.reason), turn: e.data.turn_id ?? "" } };
    case "session.drained":
    case "session.stopped_no_access":
      return note(c, e.seq, e.kind, sentence(e.data.why), "warning");
    case "session.idle_stop":
      return note(c, e.seq, e.kind, e.data.words === undefined || e.data.words === "" ? "Stopped after it sat idle." : sentence(e.data.words));
    case "session.deleted":
      // The server's words when there is more to say (its project deleted, and by whom).
      return note(c, e.seq, e.kind, e.data.words === undefined || e.data.words === "" ? "The session was deleted." : sentence(e.data.words), "warning");
    case "session.renamed":
      // The name is the header's, read from the session; a note in the transcript for each rename, or
      // for the first prompt naming it, would say nothing a person acts on.
      return c;
    case "login.refused":
      return note(c, e.seq, e.kind, sentence(e.data.reason), "warning");
    case "restore.chosen":
      return note({ ...c, savesSeq: e.seq }, e.seq, e.kind, e.data.lost === undefined || e.data.lost === "" ? "A lost save was dealt with." : sentence(e.data.lost));
    case "workspace.removed":
      // Routine: a workspace removed after its work was saved is nothing a person acts on.
      return { ...c, savesSeq: e.seq };
    case "workspace.discarded":
      return note({ ...c, savesSeq: e.seq }, e.seq, e.kind, e.data.lost === undefined || e.data.lost === "" ? "What its workspace held unsaved was discarded." : sentence(e.data.lost), "warning");
    case "save.settled":
      // A save that worked is routine; one that failed puts work at risk.
      return e.data.state === "saved" ? { ...c, savesSeq: e.seq } : note({ ...c, savesSeq: e.seq }, e.seq, e.kind, e.data.reason === undefined || e.data.reason === "" ? "Its work was not saved." : sentence(e.data.reason), "warning");
    case "checkpoint.made":
    case "landing.started":
      // Routine, or said once it ends (`landing.ended`).
      return { ...c, landingSeq: e.seq };
    case "landing.ended": {
      const c2 = note({ ...c, landingSeq: e.seq, landed: new Map(c.landed).set(e.data.landing, { state: e.data.state, reason: e.data.reason ?? "" }) }, e.seq, e.kind, landingWords(e.data.state, e.data.branch, e.data.reason ?? ""), e.data.state === "pushed" || e.data.state === "nothing" || e.data.state === "declined" ? "plain" : "warning");
      // The note just added names its landing.
      const last = c2.entries.at(-1);
      return last !== undefined && last.kind === "note" && last.note.seq === e.seq ? { ...c2, entries: [...c2.entries.slice(0, -1), { kind: "note", note: { ...last.note, landing: e.data.landing } }] } : c2;
    }
    case "pull_request.changed": {
      const d = e.data;
      const ok = d.state === "open" || d.state === "merging" || d.state === "merged" || d.state === "closed";
      return note({ ...c, landingSeq: e.seq }, e.seq, e.kind, pullWords(d.forge ?? "github", d.state, d.number, d.head, d.base ?? "", d.reason ?? "", d.repository_name ?? ""), ok ? "plain" : "warning");
    }
    case "export.changed": {
      // On its way is the Saves tab's to show; how it ended is said here.
      const d = e.data;
      const saves = { ...c, savesSeq: e.seq };
      // A machine by its name, never its id; one with none, or an older event, is "another machine".
      const on = d.machine === undefined || d.machine === "" ? "another machine" : d.machine;
      if (d.state === "exported") return note(saves, e.seq, e.kind, `The work left on ${on} was exported as the branch ${d.branch ?? ""}.`);
      if (d.state === "partial") {
        const detail = d.reason === undefined || d.reason === "" ? "See Saves for each repository." : sentence(d.reason);
        return note(saves, e.seq, e.kind, `Part of the work left on ${on} was exported as the branch ${d.branch ?? ""}. ${detail}`, "warning");
      }
      if (d.state === "refused" || d.state === "failed") return note(saves, e.seq, e.kind, d.reason === undefined || d.reason === "" ? "The export did not happen." : sentence(d.reason), "warning");
      return saves;
    }
    case "workspace.placed": {
      // A move is a placement on another machine than the last one. `inc` counts the session's
      // workspaces on one machine, so a workspace made again on the same machine is no move.
      const moved = c.node !== null && c.node !== e.data.node;
      const placed = { ...c, savesSeq: e.seq, node: e.data.node, firstPlaced: c.node === null && c.firstPlaced === null ? { seq: e.seq, node: e.data.node, machine: e.data.machine ?? "", at: c.entries.length } : c.firstPlaced };
      return moved ? note(placed, e.seq, e.kind, movedWords(e.data.machine ?? "")) : placed;
    }
    case "repository.changed":
      // The project's repository has a new address: a fact of the session's, said as the server wrote it.
      return note(c, e.seq, e.kind, /[.!?]$/.test(e.data.words) ? e.data.words : `${e.data.words}.`, "plain");
    case "network.refused":
      // What the workspace's proxy refused, in the server's words. An agent's own call is said
      // quietly: the agent goes on without it, and a person's own code may still need it.
      // As the server wrote them, with a full stop: they begin with a host, whose case is its own.
      // The command that helps, where one does, comes apart from the words, to copy whole.
      return note(c, e.seq, e.kind, /[.!?]$/.test(e.data.words) ? e.data.words : `${e.data.words}.`, e.data.agent_own === undefined || e.data.agent_own === "" ? "warning" : "plain", e.data.command ?? "");
    case "project.env_changed":
      // When a change of the project's variables and secrets applies, in the server's words:
      // from the session's next message. Never a value, which the event does not hold.
      return note(c, e.seq, e.kind, e.data.words === "" ? "The project's variables and secrets changed." : sentence(e.data.words));
  }
};

const withRequest = (c: Conversation, turn: string, id: string, change: (r: Request) => Request): Conversation =>
  withTurn(c, turn, (t) => {
    const r = t.requests.get(id);
    if (r === undefined) return t;
    const requests = new Map(t.requests);
    requests.set(id, change(r));
    return { ...t, requests };
  });

/** The landings an ask to publish names: what came of each is said on its card, not again in a note. */
export const cardedLandings = (c: Conversation): ReadonlySet<string> => {
  const out = new Set<string>();
  for (const t of c.turns.values()) for (const r of t.requests.values()) if (r.publish !== null) out.add(r.publish.landing);
  return out;
};

/** The request a person may answer now: open, not answered, not closed. */
export const openRequest = (c: Conversation): { readonly turn: Turn; readonly request: Request } | null => {
  for (const t of [...c.turns.values()].reverse()) {
    if (t.phase === "settled") continue;
    for (const r of t.requests.values()) if (r.answer === null && r.closed === null) return { turn: t, request: r };
  }
  return null;
};

/** The oldest turn not settled: the one a stop stops (`store.stop_open_turn`). */
export const oldestOpen = (c: Conversation): Turn | undefined => [...c.turns.values()].filter((t) => t.phase !== "settled").sort((a, b) => a.ordinal - b.ordinal)[0];

/** Whether a turn is under way (queued, running or stopping): the composer queues the next one after it. */
export const busy = (c: Conversation): boolean => [...c.turns.values()].some((t) => t.phase !== "settled");

/**
 * `older` (a span of the record before `newer` started) in front of `newer`: its turns and notes
 * first, then `newer`'s; then the events `newer` kept for turns it didn't hold, in their order,
 * now that their turns may be there. What `newer` says now (its wait, its last event) stands.
 */
export const prepend = (older: Conversation, newer: Conversation): Conversation => {
  const turns = new Map(older.turns);
  for (const [id, t] of newer.turns) turns.set(id, t);
  const seen = new Set(older.entries.flatMap((e) => (e.kind === "turn" ? [e.id] : [])));
  const entries = [...older.entries, ...newer.entries.filter((e) => e.kind !== "turn" || !seen.has(e.id))];
  // A move across the pages' boundary: the newer page's first placement, on another machine than the older page's last.
  const moved = newer.firstPlaced !== null && older.node !== null && older.node !== newer.firstPlaced.node ? newer.firstPlaced : null;
  // Where it fell among the newer page's entries, less those the older page already holds.
  const at = moved === null ? 0 : older.entries.length + newer.entries.slice(0, moved.at).filter((e) => e.kind !== "turn" || !seen.has(e.id)).length;
  const movedNote: Entry | null = moved === null ? null : { kind: "note", note: { seq: moved.seq, kind: "workspace.placed", words: movedWords(moved.machine), tone: "plain", command: "" } };
  const placedEntries = movedNote === null ? entries : [...entries.slice(0, at), movedNote, ...entries.slice(at)];
  let merged: Conversation = { entries: placedEntries, turns, waiting: newer.waiting, lastSeq: newer.lastSeq, node: newer.node ?? older.node, firstPlaced: older.firstPlaced ?? (older.node === null ? newer.firstPlaced : null), orphans: [], landingSeq: Math.max(older.landingSeq, newer.landingSeq), savesSeq: Math.max(older.savesSeq, newer.savesSeq), landed: new Map([...older.landed, ...newer.landed]) };
  for (const e of [...older.orphans, ...newer.orphans].sort((a, b) => a.seq - b.seq)) merged = foldOne(merged, e);
  return merged;
};
