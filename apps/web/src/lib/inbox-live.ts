import type { QueryClient, QueryFilters } from "@tanstack/react-query";
import { TRPCClientError } from "@trpc/client";

import type { WorkbenchEventDto } from "./api.ts";
import { isConversationKey } from "./conversation-live.ts";
import { liveUpdate } from "./telemetry.ts";
import type { TrpcProxy } from "./trpc.ts";

/**
 * How long the inbox's rows count as fresh: the event stream keeps them current row by row, so
 * mounting the inbox again (Sessions after Settings) shows them without a second read.
 */
export const INBOX_STALE_MS = 60_000;

/** Every row of the Sessions inbox, in one read. */
export const inboxQuery = (trpc: TrpcProxy) =>
  trpc.sessions.inbox.queryOptions(undefined, { staleTime: INBOX_STALE_MS });

/**
 * Everything under `sessions` but what the event stream patches: the inbox's list (row by row,
 * `makeInboxPatcher`) and the conversations' pages (`makeConversationPatcher`). What a reconnect
 * marks stale; the patched reads are never read whole again for one session.
 */
export const sessionsButPatched = (trpc: TrpcProxy): QueryFilters => {
  const inboxKey = JSON.stringify(trpc.sessions.inbox.queryKey());
  return {
    ...trpc.sessions.pathFilter(),
    predicate: (query) =>
      JSON.stringify(query.queryKey) !== inboxKey && !isConversationKey(query.queryKey),
  };
};

/** What patching reads of a row: which session, worktree and change it is, and its status. */
export interface PatchableRow {
  readonly session: { readonly id: string; readonly worktreeId: string; readonly status: string };
  readonly annotation: { readonly changeId: string | null } | null;
}

type Rows = ReadonlyArray<PatchableRow>;

/** A row read again replaces its old one, or joins the list; null takes it out. */
export const withRow = <R extends PatchableRow>(
  rows: ReadonlyArray<R>,
  id: string,
  row: R | null,
): ReadonlyArray<R> => {
  const rest = rows.filter((each) => each.session.id !== id);
  return row === null ? rest : [row, ...rest];
};

/** The ids of the rows an event is about: the session it names, or the rows of its worktree or change. */
export const rowsAbout = (event: WorkbenchEventDto, rows: Rows): ReadonlyArray<string> => {
  const ids = new Set<string>();
  if (event.sessionId !== undefined) ids.add(event.sessionId);
  for (const row of rows) {
    if (event.changeId !== undefined && row.annotation?.changeId === event.changeId)
      ids.add(row.session.id);
    if (event.worktreeId !== undefined && row.session.worktreeId === event.worktreeId)
      ids.add(row.session.id);
  }
  return [...ids];
};

/** The event types that move one session's row; the rest of the list stays as it is. */
const ROW_EVENTS: ReadonlySet<string> = new Set([
  "session",
  "session-change",
  "review-comment",
  "worktree",
]);
/**
 * A running row says what its agent is doing, which moves with every item of its conversation: an
 * `agent-conversation` event reads it again, at most once in this long, so a streaming reply costs
 * one row read every two seconds, not one per item.
 */
export const ACTIVITY_READ_GAP_MS = 2_000;

/** The event types that can move rows the event does not name: the list is read again. */
const LIST_EVENTS: ReadonlySet<string> = new Set(["project", "organization", "resync"]);

/**
 * Keep the inbox's cached list current from one event: re-read only the rows it is about and
 * patch them in, or read the whole list again when it names no row (a project renamed or shared,
 * membership moved). Reads for one row never overlap: an event that lands while its row is being
 * read asks for one more read when that one ends, so the row always ends on the newest state.
 */
export const makeInboxPatcher = (queryClient: QueryClient, trpc: TrpcProxy) => {
  const reading = new Map<string, { again: boolean }>();
  const key = trpc.sessions.inbox.queryKey();

  const readRow = async (id: string): Promise<void> => {
    const running = reading.get(id);
    if (running !== undefined) {
      running.again = true;
      return;
    }
    const state = { again: false };
    reading.set(id, state);
    try {
      do {
        state.again = false;
        // A live update, its own trace even when it runs after an await or a gap (SLNT-1408).
        const row = await liveUpdate(() =>
          queryClient.fetchQuery({
            ...trpc.sessions.inboxRow.queryOptions({ id }),
            staleTime: 0,
            gcTime: 0,
            retry: false,
          }),
        ).catch((error: unknown) => (isNotFound(error) ? null : undefined));
        // A failed read leaves the row as it was; the next event or reconnect reads it again.
        if (row !== undefined)
          queryClient.setQueryData<Rows>(key, (rows) =>
            rows === undefined ? rows : withRow(rows, id, row),
          );
      } while (state.again);
    } finally {
      reading.delete(id);
    }
  };

  // When each running row was last read for its activity, and the reads put off until the gap ends.
  const activityReadAt = new Map<string, number>();
  const activityLater = new Set<string>();
  const readActivity = (id: string): void => {
    if (activityLater.has(id)) return;
    const wait = (activityReadAt.get(id) ?? -Infinity) + ACTIVITY_READ_GAP_MS - Date.now();
    const read = () => {
      activityLater.delete(id);
      activityReadAt.set(id, Date.now());
      void readRow(id);
    };
    if (wait <= 0) return read();
    activityLater.add(id);
    setTimeout(read, wait);
  };

  return (event: WorkbenchEventDto): void => {
    const rows = queryClient.getQueryData<Rows>(key);
    // Nothing cached: the inbox reads the whole list when it mounts.
    if (rows === undefined) return;
    if (event.type === "agent-conversation") {
      const running = rows.find(
        (row) => row.session.id === event.sessionId && row.session.status === "running",
      );
      if (running !== undefined) readActivity(running.session.id);
      return;
    }
    if (LIST_EVENTS.has(event.type)) {
      void queryClient.invalidateQueries({ queryKey: key, exact: true });
      return;
    }
    if (!ROW_EVENTS.has(event.type)) return;
    for (const id of rowsAbout(event, rows)) void readRow(id);
  };
};

const isNotFound = (error: unknown): boolean =>
  error instanceof TRPCClientError && error.data?.code === "NOT_FOUND";
