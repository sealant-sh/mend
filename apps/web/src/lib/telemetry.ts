import type { AnyRouter } from "@tanstack/react-router";

import { type BrowserTelemetry, pageTelemetry } from "./telemetry-config.ts";

/**
 * What the app reports to Sentry, and the one door to it (SLNT-1349). The SDK is its own chunk,
 * fetched only on a page served with a DSN (`telemetry-config.ts`): a page without one loads none
 * of it and sends nothing. Everything here is a no-op on the server and when telemetry is off.
 */

type Reporter = typeof import("./telemetry-sentry.ts");

let reporter: Reporter | null = null;
let started = false;

/** Errors caught before the SDK arrived: reported when it does, the first few only. */
const early: Array<unknown> = [];
const EARLY_LIMIT = 10;

const load = async (telemetry: BrowserTelemetry, router: AnyRouter): Promise<void> => {
  try {
    const loaded = await import("./telemetry-sentry.ts");
    loaded.start(telemetry, router);
    reporter = loaded;
    for (const error of early.splice(0)) loaded.reportCaught(error);
  } catch {
    // A chunk that does not load leaves the page as it was: reporting is never in the way.
    early.length = 0;
  }
};

/** Start reporting for this page, once, if it was served with a DSN. */
export const startTelemetry = (router: AnyRouter): void => {
  const telemetry = pageTelemetry();
  if (telemetry === null || started) return;
  started = true;
  void load(telemetry, router);
};

/**
 * Report an error a boundary caught (a route's error screen, a tab's or a session's), which
 * React hands to no page-wide handler. A refusal or failure Mend's server answered with is
 * reported there, with its cause, and not again here.
 */
export const reportCaught = (error: unknown): void => {
  if (reporter !== null) reporter.reportCaught(error);
  else if (started && early.length < EARLY_LIMIT) early.push(error);
};

// ─── Actions: a person's start or send, as the root of its own trace ────────────────────────

/** Where a later span links back to: the trace and span an action ran as. */
export interface TraceRef {
  readonly traceId: string;
  readonly spanId: string;
}

/** An action as it runs: what it learns, and the calls it makes after an await. */
export interface Action {
  /** Ids and enums only (CONTRACT.md, Traces): `mend.session_id`, `mend.turn_id`. */
  readonly annotate: (attributes: Readonly<Record<string, string>>) => void;
  /**
   * Make `call` part of this action. A tRPC call made in the action's first, synchronous step is
   * already; one made after an await (the outbox sends in turn) is not, unless it goes through here.
   */
  readonly within: <A>(call: () => A) => A;
  /** The action's trace, for a span that comes after it; null when telemetry is off. */
  readonly ref: TraceRef | null;
}

const UNTRACED: Action = { annotate: () => undefined, within: (call) => call(), ref: null };

/** What an action's span reads as: a phrase (`start session`) under `mend.web.<area>`. */
export interface ActionName {
  readonly name: string;
  readonly op: string;
}

/**
 * Run `run` as an action, a person's start or send: the root span of a trace of its own, which
 * its calls to Mend's server carry on (lib/trpc.ts). With telemetry off, `run` runs as it would
 * have.
 */
export const traceAction = <A>(
  action: ActionName,
  attributes: Readonly<Record<string, string>>,
  run: (action: Action) => Promise<A>,
): Promise<A> =>
  reporter === null ? run(UNTRACED) : reporter.traceAction(action, attributes, run);

// ─── Live updates: what the event stream reads, apart from the page ─────────────────────────

let live = 0;

/**
 * Run `read` as a live update: the calls it makes as it runs (an event's reads, the refetches its
 * invalidations start) go out in a trace of their own, never in the page's load or navigation,
 * which they would hold open for as long as events keep coming (SLNT-1408).
 */
export const liveUpdate = <A>(read: () => A): A => {
  live += 1;
  try {
    return read();
  } finally {
    live -= 1;
  }
};

/** The tRPC operation context keys, and the request headers, that say where a call belongs. */
const ACTION_CONTEXT = "mendAction";
const ACTION_HEADER = "x-mend-action";
const LIVE_CONTEXT = "mendLive";
const LIVE_HEADER = "x-mend-live";

/**
 * What a tRPC operation made now carries in its context: the action it is part of, if any; else
 * whether it is a live update, made in one (`liveUpdate`) or repeating a read the open page load
 * or navigation already made (a poll, a refetch).
 */
export const callContext = (op: {
  readonly type: string;
  readonly path: string;
  readonly input: unknown;
}): Readonly<Record<string, string | true>> => {
  if (reporter === null) return {};
  const key = reporter.currentAction();
  if (key !== null) return { [ACTION_CONTEXT]: key };
  return live > 0 || reporter.repeatsPageRead(op) ? { [LIVE_CONTEXT]: true } : {};
};

/** Whether a call was stamped as a live update (`callContext`). */
export const isLive = (context: Readonly<Record<string, unknown>>): boolean =>
  context[LIVE_CONTEXT] === true;

/**
 * The headers a request's operations' contexts give it: the first action any of its calls was
 * made in, or that every call in it is a live update. Neither leaves the browser (`actionFetch`).
 */
export const actionHeaders = (
  contexts: ReadonlyArray<Readonly<Record<string, unknown>>>,
): Record<string, string> => {
  const key = contexts
    .map((context) => context[ACTION_CONTEXT])
    .find((each) => typeof each === "string");
  if (typeof key === "string") return { [ACTION_HEADER]: key };
  return contexts.length > 0 && contexts.every(isLive) ? { [LIVE_HEADER]: "1" } : {};
};

/**
 * `fetch` for Mend's tRPC links: a request that names an action goes out with that action's span
 * active, so its `http.client` span and trace headers are the action's. A live update or a
 * background read goes out in a trace of its own. Neither header leaves.
 */
export const actionFetch =
  <U, I extends { readonly headers?: HeadersInit | undefined } | undefined, R>(
    fetch: (url: U, init?: I) => R,
  ) =>
  (url: U, init?: I): R => {
    const headers = new Headers(init?.headers);
    const key = headers.get(ACTION_HEADER);
    const apart = headers.has(LIVE_HEADER);
    headers.delete(ACTION_HEADER);
    headers.delete(LIVE_HEADER);
    const send =
      init !== undefined && (key !== null || apart)
        ? () => fetch(url, { ...init, headers })
        : () => fetch(url, init);
    if (reporter === null) return send();
    return key === null
      ? reporter.aside(String(url), send, apart)
      : reporter.withinAction(key, send);
  };

// ─── A turn's first visible output ──────────────────────────────────────────────────────────

/** A turn this tab waits to see the agent answer, since when, and the send it came from. */
export interface Awaiting {
  readonly sessionId: string;
  readonly since: number;
  readonly from: "send" | "event";
  readonly ref: TraceRef | null;
}

const awaiting = new Map<string, Awaiting>();
/** Turns whose output this tab already showed: never measured again. */
const shown = new Set<string>();
const AWAITING_LIMIT = 50;

/** The oldest entries go first once there are more than `AWAITING_LIMIT`: a tab open for days. */
const keepRecent = (held: Map<string, Awaiting> | Set<string>): void => {
  for (const key of held.keys()) {
    if (held.size <= AWAITING_LIMIT) return;
    held.delete(key);
  }
};

/**
 * This tab waits for `turnId`'s first output: since this tab sent it (`send`, linked to the send's
 * trace, and it wins over an event that saw the turn first), or since an event showed the turn open
 * with nothing of the agent's yet (`event`).
 */
export const awaitTurnOutput = (
  sessionId: string,
  turnId: string,
  from: "send" | "event",
  ref: TraceRef | null = null,
  since: number = Date.now(),
): void => {
  if (reporter === null || shown.has(turnId)) return;
  const held = awaiting.get(turnId);
  if (held !== undefined && (from === "event" || held.from === "send")) return;
  awaiting.set(turnId, { sessionId, since: Math.min(held?.since ?? since, since), from, ref });
  keepRecent(awaiting);
};

/** The agent's first output for these turns is on the page now: each waited-for one is measured. */
export const turnOutputShown = (turnIds: Iterable<string>): void => {
  if (reporter === null) return;
  for (const turnId of turnIds) {
    if (shown.has(turnId)) continue;
    shown.add(turnId);
    keepRecent(shown);
    const waited = awaiting.get(turnId);
    if (waited === undefined) continue;
    awaiting.delete(turnId);
    reporter.firstVisibleOutput(turnId, waited);
  }
};
