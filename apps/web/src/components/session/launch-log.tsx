import { Button } from "@mend/ui/components/ui/button";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@mend/ui/components/ui/collapsible";
import { cn } from "@mend/ui/lib/utils";
import { useQuery } from "@tanstack/react-query";
import { ChevronRightIcon } from "lucide-react";

import { launchLogRows } from "#/lib/launch-log";
import { failureWords } from "#/lib/refusal";
import { useTRPC } from "#/lib/trpc";

/** How often the log is read again while the session starts. */
const STARTING_REFETCH_MS = 3000;

/**
 * The session's build and boot log: each step Mend saw of this session's latest launch, timed from
 * its start. Closed until a person opens it, and read only then. It sits under the starting line
 * while the session starts or once its start failed, and in the Details view at any time.
 */
export function LaunchLog({
  sessionId,
  starting,
}: {
  readonly sessionId: string;
  readonly starting: boolean;
}) {
  return (
    <Collapsible className="mt-1">
      <CollapsibleTrigger className="group flex min-h-8 items-center gap-1.5 rounded-md text-row text-muted-foreground outline-none hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 max-lg:min-h-11">
        <ChevronRightIcon
          aria-hidden
          className="size-4 transition-transform group-data-panel-open:rotate-90 motion-reduce:transition-none"
        />
        Build and boot log
      </CollapsibleTrigger>
      <CollapsibleContent>
        <LaunchLogRows sessionId={sessionId} starting={starting} />
      </CollapsibleContent>
    </Collapsible>
  );
}

function LaunchLogRows({
  sessionId,
  starting,
}: {
  readonly sessionId: string;
  readonly starting: boolean;
}) {
  const trpc = useTRPC();
  const log = useQuery({
    ...trpc.sessions.launchLog.queryOptions({ id: sessionId }),
    refetchInterval: starting ? STARTING_REFETCH_MS : false,
  });
  if (log.isPending) {
    return <p className="py-2 text-row text-muted-foreground">Reading the log…</p>;
  }
  if (log.isError) {
    return (
      <div className="flex flex-wrap items-center gap-2 py-2 text-row">
        <span role="alert" className="text-muted-foreground">
          The log didn't load. {failureWords(log.error, "")}
        </span>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="max-lg:h-11"
          onClick={() => void log.refetch()}
        >
          Try again
        </Button>
      </div>
    );
  }
  const rows = launchLogRows(log.data);
  if (rows.length === 0) {
    return (
      <p className="py-2 text-row text-muted-foreground">
        {starting ? "Nothing logged yet." : "Mend has no log of this session's start."}
      </p>
    );
  }
  return (
    <ol aria-label="Build and boot log" className="mt-1 border-t text-meta">
      {rows.map((row, index) => (
        <li key={row.seq} className="flex gap-3 border-b py-1 last:border-b-0">
          <span className="w-14 shrink-0 font-mono text-faint tabular-nums">{row.elapsed}</span>
          <span
            className={cn(
              "min-w-0 flex-1 wrap-anywhere",
              starting && index === rows.length - 1 ? "text-foreground" : "text-foreground-2",
            )}
          >
            <span className={cn(row.failed && "text-destructive")}>{row.words}</span>
            {row.detail === null ? null : (
              <>
                <span className="text-faint"> · </span>
                <span className="font-mono whitespace-pre-wrap">{row.detail}</span>
              </>
            )}
          </span>
        </li>
      ))}
    </ol>
  );
}
