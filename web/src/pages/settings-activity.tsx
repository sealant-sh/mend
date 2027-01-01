import { Button } from "@mend/ui/components/ui/button";
import { infiniteQueryOptions, useInfiniteQuery, useSuspenseQuery } from "@tanstack/react-query";

import { readAudit } from "#/api/routes.ts";
import { QueryError, QueryPending, QueryStale } from "#/components/route-screens.tsx";
import { SettingRow, SettingSection, SettingsPage } from "#/components/settings/settings-page.tsx";
import { activityWords } from "#/lib/activity.ts";
import { failureOf, read } from "#/lib/queries.ts";
import { meQuery } from "#/lib/session.ts";
import { day, since } from "#/lib/time.ts";

/**
 * Settings → Activity: the organization's log of every change of access, for its owners
 * (docs/blood-access.md, "The audit log"), each in a sentence, newest first: the server gives it
 * 200 rows at a time before a row (`before`), and "Show older" asks for the next page.
 */

const PAGE = 200;

const activityQuery = () =>
  infiniteQueryOptions({
    queryKey: ["audit"],
    queryFn: ({ pageParam }) => read(readAudit(pageParam)),
    initialPageParam: 0,
    // A full page may have more before it: the next starts below its oldest row.
    getNextPageParam: (last) => (last.events.length < PAGE ? undefined : last.events.at(-1)?.id),
    retry: false,
  });

export function ActivitySettings() {
  const me = useSuspenseQuery(meQuery()).data;
  const owner = me.role === "owner";
  return (
    <SettingsPage page="activity" intro={`Every change of who may do what in ${me.organization_name}: invitations, roles, keys, sharing, machines and network policies, with who made it and when. Its rows hold names, never a password, a key or a link.`}>
      {owner ? <Log /> : <SettingRow label="Only the organization's owners read its activity." description="Ask one of them if you need to know who changed something." />}
    </SettingsPage>
  );
}

function Log() {
  const log = useInfiniteQuery(activityQuery());
  const events = log.data?.pages.flatMap((p) => p.events) ?? [];
  return (
    <SettingSection title="What changed" description="Newest first.">
      {log.isPending ? (
        <QueryPending what="the organization's activity" />
      ) : log.data === undefined ? (
        <QueryError failure={failureOf(log.error)} what="the organization's activity" retry={() => void log.refetch()} retrying={log.isFetching} />
      ) : (
        <>
          {log.isError ? <QueryStale failure={failureOf(log.error)} what="the organization's activity" retry={() => void log.refetch()} retrying={log.isFetching} /> : null}
          {events.length === 0 ? (
            <SettingRow label="Nothing yet" description="Changes of access show here as they're made." />
          ) : (
            <ol aria-label="Activity" className="grid">
              {events.map((e) => (
                <li key={e.id} className="grid gap-0.5 border-b py-3 max-lg:px-4">
                  <span className="text-row text-foreground">{activityWords(e)}</span>
                  <time dateTime={e.at} title={day(e.at)} className="text-meta text-foreground-2">
                    {since(e.at)}
                  </time>
                </li>
              ))}
            </ol>
          )}
          {log.hasNextPage ? (
            <div className="py-3 max-lg:px-4">
              <Button variant="outline" size="sm" className="max-lg:h-11" disabled={log.isFetchingNextPage} onClick={() => void log.fetchNextPage()}>
                {log.isFetchingNextPage ? "Reading older changes…" : "Show older"}
              </Button>
            </div>
          ) : null}
        </>
      )}
    </SettingSection>
  );
}
