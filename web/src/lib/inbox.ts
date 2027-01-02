import type { Me, SessionSummary, WaitingReason } from "#/api/generated.ts";

/**
 * The inbox, read from the session summaries (`GET /summaries` and its feed), never from a
 * session's content. Its groups are DESIGN.md §3's, in order: Waiting on you, To review, Running,
 * Snoozed and Done. Each session is in exactly one.
 */

export type Group = "waiting" | "review" | "running" | "snoozed" | "done";

export const GROUPS: ReadonlyArray<{ readonly id: Group; readonly label: string; readonly open: boolean }> = [
  { id: "waiting", label: "Waiting on you", open: true },
  { id: "review", label: "To review", open: true },
  { id: "running", label: "Running", open: false },
  { id: "snoozed", label: "Snoozed", open: false },
  { id: "done", label: "Done", open: false },
];

/** Who reads the inbox: whose sessions are theirs, and whether they run the server. */
export type Reader = { readonly id: string; readonly operator: boolean };

export const readerOf = (m: Me): Reader => ({ id: m.person, operator: m.operator });

/** Where the session's save stands (`save`): `not_saved` is work at risk. */
export const saveOf = (s: SessionSummary): string => s.save;

const ACTIVE = new Set(["starting", "running", "waiting", "stopping", "waiting_on_you"]);


/**
 * What a session waits on, in its own short words, by the server's reason (`waiting_reason`): a
 * code this console does not know is a plain "Waiting". Whose the wait is comes from `waiting_on`
 * (`waitIsMine`), not from the reason.
 */
/**
 * Words for every code this version's server says (`WaitingReason`, from the API document's
 * `x-mend-waiting`): a code the server adds and these lack fails the type check.
 */
const WAIT_WORDS: Readonly<Record<WaitingReason, string>> = {
  no_login: "Needs your login",
  login_refused: "Your login was refused",
  git_consent: "Asks about your Git login",
  no_logins_kept: "Server keeps no logins",
  no_machine: "No machine can take it",
  node_silent: "Its machine isn't answering",
  node_drained: "Moving to another machine",
  removal_holds: "Finishing its last clean-up",
  git_probe: "Checking the repositories",
  store_slow: "Waiting for the store",
  network_policy: "Waiting for its network policy",
  image_preparing: "Waiting for a machine's workspace image",
  image_failed: "A machine's workspace image failed",
  checkpointing: "Finished, saving its checkpoint",
};

/** A newer server's code, or any other string, reads as "Waiting", as before. */
export const waitWords = (reason: string): string => (Object.hasOwn(WAIT_WORDS, reason) ? WAIT_WORDS[reason as WaitingReason] : "Waiting");

/**
 * Whether a wait is on the person reading, by `waiting_on` (who must act): the owner's own request,
 * login and Git-login question, and the operator's server without its key. `machine`, `server`,
 * `other` and a word this console does not know are on no one.
 */
export const waitIsMine = (waitingOn: string, owner: boolean, operator: boolean): boolean =>
  ((waitingOn === "request" || waitingOn === "login" || waitingOn === "git_consent") && owner) || (waitingOn === "operator" && operator);

/** What the session's owner must do, by `waiting_on`. */
const OWNERS = new Set(["request", "login", "git_consent"]);

/** Whether session `s` waits on `me`: by who must act, and an open request of their own agent's. */
export const waitsOn = (s: SessionSummary, me: Reader): boolean =>
  waitIsMine(s.waiting_on, s.owner_id === me.id, me.operator) || (s.state === "waiting_on_you" && s.owner_id === me.id);

/**
 * A session's last landing, by its row's state (`landings.state`, `docs/blood-capture-step6-landing.md`):
 * `marking`, `deriving`, `committing`, `asking` (an agent's call waits for the person's answer) and
 * `pushing` while it goes; then `pushed` (landed), `nothing` (nothing new since the last landing to
 * that branch), `refused` (for good), `declined` (the person said no, or nobody answered) or
 * `failed` (asking again tries again). A newer server's word is said as it is, and is never taken as landed.
 */
export type Landing = { readonly words: string; readonly landed: boolean; readonly going: boolean };

const LANDINGS: ReadonlyMap<string, Landing> = new Map([
  ["marking", { words: "Landing", landed: false, going: true }],
  ["deriving", { words: "Landing", landed: false, going: true }],
  ["committing", { words: "Landing", landed: false, going: true }],
  // The agent's call of `land` (docs/blood-git-logins.md, 8) asks the person before it pushes.
  ["asking", { words: "Asks to push", landed: false, going: true }],
  ["pushing", { words: "Landing", landed: false, going: true }],
  ["pushed", { words: "Landed", landed: true, going: false }],
  ["partial", { words: "Partially landed", landed: false, going: false }],
  ["nothing", { words: "Nothing new to land", landed: true, going: false }],
  ["refused", { words: "Not landed", landed: false, going: false }],
  ["failed", { words: "Landing failed", landed: false, going: false }],
  ["declined", { words: "Not pushed", landed: false, going: false }],
]);

/** The landing's state in words, or null when the session has none. */
export const landingOf = (state: string): Landing | null =>
  state === "" ? null : (LANDINGS.get(state) ?? { words: state.charAt(0).toUpperCase() + state.slice(1).replace(/_/g, " "), landed: false, going: false });

/**
 * Whether the session worked on past its last landing that pushed (`since_landing`): its
 * newest checkpoint is past the one that landing took. A server too old to say says no.
 */
export const sinceLanding = (s: SessionSummary): boolean => s.since_landing === true;

/** The group of session `s`, for person `me`, at time `now`. */
export const groupOf = (s: SessionSummary, me: Reader, now: number): Group => {
  // Work at risk is on the person who owns it, whatever else the session does.
  if (s.owner_id === me.id && saveOf(s) === "not_saved") return "waiting";
  if (s.done_at !== "") return "done";
  const snoozed = Date.parse(s.snoozed_until);
  if (!Number.isNaN(snoozed) && snoozed > now) return "snoozed";
  if (waitsOn(s, me)) return "waiting";
  const landing = landingOf(s.landing);
  if (ACTIVE.has(s.state) || landing?.going === true) return "running";
  // A last turn that failed is to review, whatever it changed or landed: a start that failed at
  // getting the code changed nothing, and must not pass for one that finished well. Until it is
  // marked done, or a later turn goes well. One the person stopped is as any other.
  if (s.state === "failed" || s.last_outcome === "failed") return "review";
  // A landed change is done, until the session works on past it (`since_landing`): then the new
  // work is to review.
  return s.files > 0 && (landing?.landed !== true || sinceLanding(s)) ? "review" : "done";
};

/** The state, as one sentence-case word or two (DESIGN.md §4), for the one reading it. */
export const stateWord = (s: SessionSummary, me: Reader): string => {
  if (waitsOn(s, me)) return "Waiting on you";
  switch (s.state) {
    case "starting":
      return "Starting";
    case "running":
      return "Running";
    case "stopping":
      return "Stopping";
    case "waiting":
      // Another's wait on its owner is said as theirs; the rest in the reason's own words.
      return OWNERS.has(s.waiting_on) ? `Waiting on ${s.owner_name}` : waitWords(s.waiting_reason);
    case "waiting_on_you":
      return `Waiting on ${s.owner_name}`;
    case "completed":
      return "Completed";
    case "failed":
      return "Failed";
    case "stopped":
      return "Stopped";
    case "idle":
      return "Idle";
    default:
      // A newer server's word, said as it is.
      return s.state === "" ? "Idle" : s.state.charAt(0).toUpperCase() + s.state.slice(1).replace(/_/g, " ");
  }
};

/**
 * The row's muted line: what it waits on or how it ended first, so a narrow row cuts the project
 * and not the reason, then the project, its change, and another's session's owner.
 */
export const rowLine = (s: SessionSummary, me: Reader): string => {
  const status = (() => {
    if (saveOf(s) === "not_saved") return "Work not saved";
    if (waitsOn(s, me)) return s.waiting_on === "request" || s.state === "waiting_on_you" ? "Asks you" : waitWords(s.waiting_reason);
    // A session at rest says how its landing went, if it has one, in place of how its turn ended.
    const landing = ACTIVE.has(s.state) ? null : landingOf(s.landing);
    if (landing?.landed === true && sinceLanding(s)) return "Changed since landing";
    return landing === null ? stateWord(s, me) : landing.words;
  })();
  const parts = [status, s.project_name];
  if (s.files > 0) parts.push(`+${s.added} −${s.removed}`);
  // Another's session names its owner once: a wait on them says it already.
  if (s.owner_id !== me.id && status !== `Waiting on ${s.owner_name}`) parts.push(s.owner_name);
  return parts.join(" · ");
};

/** The sessions of each group, newest activity first, under the list's filter. */
export const grouped = (
  sessions: Iterable<SessionSummary>,
  me: Reader,
  now: number,
  filter: { readonly mine: boolean; readonly search: string },
): Readonly<Record<Group, ReadonlyArray<SessionSummary>>> => {
  const out: Record<Group, SessionSummary[]> = { waiting: [], review: [], running: [], snoozed: [], done: [] };
  const q = filter.search.trim().toLowerCase();
  for (const s of sessions) {
    if (filter.mine && s.owner_id !== me.id) continue;
    if (q !== "" && !`${s.title} ${s.project_name}`.toLowerCase().includes(q)) continue;
    out[groupOf(s, me, now)].push(s);
  }
  const at = (s: SessionSummary) => Date.parse(s.active_at === "" ? s.created_at : s.active_at) || 0;
  for (const g of Object.values(out)) g.sort((a, b) => at(b) - at(a) || a.id.localeCompare(b.id));
  return out;
};

/** When the soonest snooze still to come ends (ms since the epoch), or null when none does. */
export const nextSnoozeEnd = (sessions: Iterable<SessionSummary>, now: number): number | null => {
  let next: number | null = null;
  for (const s of sessions) {
    const at = Date.parse(s.snoozed_until);
    if (Number.isNaN(at) || at <= now || s.done_at !== "") continue;
    if (next === null || at < next) next = at;
  }
  return next;
};

/** A session's title, or what stands for one before it has a title. */
export const titleOf = (s: SessionSummary): string => (s.title.trim() === "" ? "Untitled session" : s.title);
