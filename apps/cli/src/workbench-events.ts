/**
 * The CLI's side of `/api/events` (the same SSE stream the web app reads), over the shared client
 * (`@mend/api-contracts/sse`): it reconnects with `Last-Event-ID`, so a dropped stream comes back
 * with a `resync` that re-reads what it may have missed. Each pointer maps to the query families
 * it can actually stale, mirroring apps/web/src/lib/workbench-events.ts, reduced to the TUI's
 * three cache families.
 */
import { MendEvent } from "@mend/api-contracts/events";
import { subscribeSse } from "@mend/api-contracts/sse";
import { Effect } from "effect";

/**
 * The TUI's three cache families: ["workbench"], ["review", changeId], and
 * ["transcript", sessionId] — the detail pane's read-only output preview.
 */
export type InvalidateFamily = "workbench" | "review" | "transcript";

/**
 * Which families one event stales. `session-progress` is deliberately nothing — it fires per
 * record line while an agent works, and the dashboard renders no live lines; treating it as a
 * pointer refetched the entire workbench on a 250ms loop for as long as a session was busy. A
 * `resync` (the stream came back, or the server may have dropped pointers) stales everything.
 */
export const eventFamilies = (event: MendEvent): ReadonlyArray<InvalidateFamily> => {
  switch (event.type) {
    case "project":
    case "worktree":
    case "session-process":
      return ["workbench"];
    // Settlement refreshes the final transcript immediately. Conversation
    // items can arrive many times per second; the live preview's bounded
    // polling reads those instead of repeatedly fetching the whole record.
    case "session":
    case "resync":
      return ["workbench", "review", "transcript"];
    case "agent-conversation":
      return ["workbench", "review"];
    // The stream is subscribed. The dashboard asks for it before its first read, so nothing it
    // holds was read before then; a later stream of its own reconnects with a `resync`.
    case "opened":
      return [];
    // A comment moves the review AND the dashboard's open-comment counts.
    case "session-change":
    case "review-comment":
      return ["workbench", "review"];
    default:
      return [];
  }
};

/** Where the CLI reads `/api/events` from, and as whom. */
export interface EventsConfig {
  readonly url: string;
  readonly token: string | null;
}

/**
 * A stream that answers nothing, not even its 25-second heartbeat, for this long is dead (a laptop
 * that slept or changed networks), and is opened again.
 */
const EVENTS_IDLE = "60 seconds";

/**
 * Every event of `/api/events` to `onEvent`, in order, until `signal` aborts or the server refuses
 * the stream (a sign-in it no longer takes). Resolves once it has stopped.
 */
export const watchServerEvents = (
  config: EventsConfig,
  onEvent: (event: MendEvent) => void,
  signal: AbortSignal,
): Promise<void> =>
  subscribeSse({
    url: `${config.url}/api/events`,
    schema: MendEvent,
    headers: config.token === null ? {} : { authorization: `Bearer ${config.token}` },
    idleTimeout: EVENTS_IDLE,
    // A newer server's pointer reaches this CLI as nothing; a warning would draw over the TUI.
    onMalformed: () => Effect.void,
    signal,
    onMessage: (message) => onEvent(message.data),
  }).done;
