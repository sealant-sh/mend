import { useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";

import { inboxQuery } from "./inbox-live.ts";
import {
  collapseMapChanges,
  groupRows,
  inboxRows,
  matchesFilters,
  type InboxFilters,
  type InboxGroup,
  type InboxRow,
  type QueuedRow,
  queuedRows,
} from "./inbox.ts";
import { usePendingStarts, withPendingStarts } from "./pending-starts.ts";
import { labelsWriter, marksWriter } from "./row-actions.ts";
import { signedInOptions } from "./sign-in.ts";
import { useTRPC } from "./trpc.ts";
import { inboxFilters, showFeatureMap } from "./ui-prefs.ts";

const subscribeToMinutes = (onChange: () => void) => {
  const timer = setInterval(onChange, 15_000);
  return () => clearInterval(timer);
};
const minuteNow = () => Math.floor(Date.now() / 60_000);

/** The current minute; re-renders only when it turns, so "4m" stays true. */
export const useMinute = (): Date => {
  const minute = useSyncExternalStore(subscribeToMinutes, minuteNow, minuteNow);
  // One Date per minute, so the memoized rows keep their props between minutes.
  return useMemo(() => new Date(minute * 60_000), [minute]);
};

/** The person's marks on sessions (snoozed, done, kept in the inbox). */
export const inboxMarksQuery = (trpc: ReturnType<typeof useTRPC>) =>
  trpc.sessions.inboxMarks.queryOptions(undefined, { staleTime: 60_000 });

/**
 * The caller's queued sessions, read again on each `queued-session` event (one was queued,
 * started, failed or cancelled) and each `adoption` event (the clone it waits on moved).
 */
export const queuedSessionsQuery = (trpc: ReturnType<typeof useTRPC>) =>
  trpc.queuedSessions.list.queryOptions();

/** The inbox as the sidebar and the phone screen show it, once its reads are in. */
export interface InboxView {
  /** Every row the filters let through, in its group. */
  readonly groups: Readonly<Record<InboxGroup, ReadonlyArray<InboxRow>>>;
  /**
   * Sessions started while their project clones, not sessions yet, by the group they wait in.
   * Listed only with every project shown: they carry no project id until they start.
   */
  readonly queued: Readonly<Record<"running" | "review", ReadonlyArray<QueuedRow>>>;
  /** Every row the person can see, filters aside: the shared-workspace count reads these. */
  readonly all: ReadonlyArray<InboxRow>;
  /**
   * Nothing to list across every project: "No sessions yet" in place of the groups. With one
   * project picked, the groups show, each saying it is empty.
   */
  readonly empty: boolean;
  /** When the rows were read, for the offline line. */
  readonly readAt: Date;
  readonly filters: InboxFilters;
  readonly now: Date;
  /** Who is signed in: only a session's owner renames it. */
  readonly viewerId: string;
  /** Feature map summary across visible projects for the sidebar's Feature map link and count. */
  readonly featureMap: {
    readonly totalFeatures: number;
    readonly defaultProjectId: string | null;
  };
  /** Reads the rows and the marks again. */
  readonly refresh: () => void;
}

export type InboxState =
  | { readonly status: "pending" }
  | {
      readonly status: "error";
      readonly error: unknown;
      readonly retry: () => void;
      readonly retrying: boolean;
    }
  | { readonly status: "success"; readonly view: InboxView };

/**
 * The inbox's reads put together: its rows, the person's marks, who they are (for "Mine"), and the
 * filters this browser keeps.
 */
export const useInbox = (): InboxState => {
  const trpc = useTRPC();
  const now = useMinute();
  const filters = inboxFilters.use();
  const featureMapEnabled = showFeatureMap.use();
  const inbox = useQuery(inboxQuery(trpc));
  const marks = useQuery(inboxMarksQuery(trpc));
  // The root route read who is signed in before any signed-in page renders.
  const viewer = useSuspenseQuery(signedInOptions(trpc));
  const queuedRead = useQuery(queuedSessionsQuery(trpc));
  // A queued session that left the list started (or was cancelled): the inbox reads its session.
  const queuedIds = (queuedRead.data ?? []).map((row) => row.id).join(",");
  const lastQueued = useRef(queuedIds);
  const refetchInbox = inbox.refetch;
  // Following the server: the list moved, so the inbox is read again. An effect, since nothing
  // but this read says a queued session became a session.
  useEffect(() => {
    const before = lastQueued.current.split(",").filter((id) => id !== "");
    lastQueued.current = queuedIds;
    if (before.some((id) => !queuedIds.split(",").includes(id))) void refetchInbox();
  }, [queuedIds, refetchInbox]);
  // A failed read of queued sessions leaves them out; the sessions themselves still list.
  const queuedList = queuedRead.isPending || queuedRead.isError ? undefined : queuedRead.data;
  const queued = useMemo(() => {
    const rows = filters.projectId === null ? queuedRows(queuedList ?? []) : [];
    return {
      running: rows.filter((row) => row.group === "running"),
      review: rows.filter((row) => row.group === "review"),
    };
  }, [queuedList, filters.projectId]);
  const me = viewer.data.userId;
  // What the person sees: the server's rows and marks, with their renames and marks still on
  // their way laid over them (a row's actions, `lib/row-actions.ts`).
  // This tab's starts still on their way to Mend, laid in as starting sessions (SLNT-1196).
  const starts = usePendingStarts();
  const overlaid = labelsWriter.useVisible(inbox.data);
  const visibleRows = useMemo(
    () => (overlaid === undefined ? undefined : withPendingStarts(overlaid, starts)),
    [overlaid, starts],
  );
  const visibleMarks = marksWriter.useVisible(marks.data);
  // Who asks for shared control is named from the roster; until it is read, the row says someone.
  const members = useQuery(trpc.organization.members.queryOptions(undefined, { retry: false }));
  const roster = members.isPending || members.isError ? undefined : members.data;
  const featureMapsRead = useQuery(
    trpc.projects.featureMapSummary.queryOptions(undefined, {
      staleTime: 30_000,
      retry: false,
      enabled: featureMapEnabled,
    }),
  );
  const featureMaps =
    !featureMapEnabled || featureMapsRead.isPending || featureMapsRead.isError
      ? undefined
      : featureMapsRead.data;
  const all = useMemo(() => {
    const names = new Map((roster ?? []).map((member) => [member.userId, member.name]));
    const raw = inboxRows({
      rows: visibleRows ?? [],
      marks: visibleMarks ?? [],
      now,
      nameOf: (userId) => names.get(userId) ?? null,
    });
    return featureMapEnabled ? collapseMapChanges(raw, featureMaps ?? []) : raw;
  }, [visibleRows, visibleMarks, now, roster, featureMapEnabled, featureMaps]);
  const featureMap = useMemo(() => {
    if (!featureMapEnabled) return { totalFeatures: 0, defaultProjectId: null };
    const list = featureMaps ?? [];
    const filtered =
      filters.projectId === null ? list : list.filter((m) => m.projectId === filters.projectId);
    const totalFeatures = filtered.reduce((sum, m) => sum + m.featureCount, 0);
    const preferred =
      filters.projectId ??
      list.find((m) => m.featureCount > 0)?.projectId ??
      list[0]?.projectId ??
      null;
    return { totalFeatures, defaultProjectId: preferred };
  }, [featureMapEnabled, featureMaps, filters.projectId]);
  const groups = useMemo(
    () => groupRows(all.filter((row) => matchesFilters(row, filters, me))),
    [all, filters, me],
  );
  // A read that failed with nothing read before it is the inbox's failure. One that failed after
  // an earlier read (offline, a server restart) keeps the rows it has: the offline band, or the
  // next event or reconnect, says the rest.
  const failed =
    (inbox.isError && inbox.data === undefined) || (marks.isError && marks.data === undefined);
  if (failed)
    return {
      status: "error",
      error: inbox.error ?? marks.error,
      retry: () => {
        if (inbox.isError) void inbox.refetch();
        if (marks.isError) void marks.refetch();
      },
      retrying: inbox.isFetching || marks.isFetching,
    };
  if (inbox.isPending || marks.isPending) return { status: "pending" };
  return {
    status: "success",
    view: {
      groups,
      queued,
      all,
      empty:
        filters.projectId === null &&
        Object.values(groups).every((rows) => rows.length === 0) &&
        queued.running.length + queued.review.length === 0,
      readAt: new Date(inbox.dataUpdatedAt),
      filters,
      now,
      viewerId: me,
      featureMap,
      refresh: () => {
        void inbox.refetch();
        void marks.refetch();
        if (featureMapEnabled) void featureMapsRead.refetch();
      },
    },
  };
};
