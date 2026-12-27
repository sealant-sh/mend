import { Lump } from "@mend/ui/components/lump";
import { Button, buttonVariants } from "@mend/ui/components/ui/button";
import { skipToken, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { ArrowRightIcon, ArrowUpRightIcon } from "lucide-react";

import { ChangeSize } from "#/components/project/sessions-tab";
import type { ProjectDetailDto } from "#/lib/api";
import { sessionLink } from "#/lib/session-sheet";
import { useTRPC } from "#/lib/trpc";

import { changePullRequests, date, pullRequestName, type Progress } from "./model.ts";

/**
 * Tier 3 machinery drill-down (Doop Frame 9: Changes / C15 / Sessions & diff).
 * Lists every session tied to the change and the changed files with line counts, keeping
 * raw sessions and diffs off the default Change Check-in sheet.
 */
export function ChangeMachinery({
  progress,
  detail,
  projectId,
  shortChangeId,
  canStop,
  stopping,
  onStop,
}: {
  progress: Progress;
  detail: ProjectDetailDto;
  projectId: string;
  shortChangeId: string;
  canStop: boolean;
  stopping: boolean;
  onStop: () => void;
}) {
  const trpc = useTRPC();
  const c = progress.change;
  const rows = progress.linked;
  const primaryRow = rows.find((r) => r.worktreeId === c.worktree) ?? rows[0];
  const changeId = primaryRow?.changeId ?? null;
  const pulls = changePullRequests(detail, c.worktree);
  const diff = useQuery(trpc.changes.diff.queryOptions(changeId ? { id: changeId } : skipToken));
  const files = diff.isPending || diff.isError ? [] : diff.data.files;
  const totalAdd = files.reduce((sum, f) => sum + f.additions, 0);
  const totalDel = files.reduce((sum, f) => sum + f.deletions, 0);
  const sessionSearch = { fromProject: projectId, fromChange: c.id };

  return (
    <div className="mx-auto grid w-full max-w-settings gap-8">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <h1 className="text-page font-semibold">Sessions and diff</h1>
          <p className="mt-1 text-meta text-muted-foreground">
            <span className="font-mono">{shortChangeId}</span> · {c.title}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {pulls.map((pr) => (
            <a
              key={pr.url}
              href={pr.url}
              target="_blank"
              rel="noreferrer"
              className={buttonVariants({ variant: "outline" })}
            >
              Open {pullRequestName(pr)}
              <ArrowUpRightIcon className="size-3.5" />
            </a>
          ))}
          {canStop ? (
            <Button variant="destructive" disabled={stopping} onClick={onStop}>
              {stopping ? "Stopping…" : "Stop change…"}
            </Button>
          ) : null}
        </div>
      </div>

      <section>
        <div className="flex items-baseline justify-between border-b pb-2.5">
          <h2 className="text-row font-semibold">Sessions</h2>
          <span className="text-meta text-muted-foreground">
            {rows.length} {rows.length === 1 ? "session" : "sessions"}
          </span>
        </div>
        {rows.length === 0 ? (
          <p className="border-b py-4 text-meta text-muted-foreground">No sessions linked yet.</p>
        ) : (
          <div className="divide-y border-b">
            {rows.map((row) => {
              const attempt = c.attempts.find((a) => a.session === row.id);
              const stepLabel = attempt
                ? c.steps[attempt.step]?.sessions[attempt.slot]?.name
                : undefined;
              return (
                <div
                  key={row.id}
                  className="flex flex-wrap items-center justify-between gap-3 py-3.5"
                >
                  <div className="flex min-w-0 flex-1 items-center gap-3">
                    <Lump status={row.status.lump} pr={row.status.pr} />
                    <div className="min-w-0 flex-1">
                      <div className="truncate font-medium text-foreground">
                        {stepLabel ?? row.title}
                      </div>
                      <div className="text-meta text-muted-foreground">
                        {[row.agent, row.model, row.status.word, date(row.updatedAt.getTime())]
                          .filter(Boolean)
                          .join(" · ")}
                      </div>
                    </div>
                  </div>
                  <div className="flex items-center gap-4">
                    <ChangeSize row={row} />
                    <Link
                      {...sessionLink(row.id)}
                      search={sessionSearch}
                      className="inline-flex items-center gap-1 text-row font-medium text-info hover:underline"
                    >
                      Open session
                      <ArrowRightIcon className="size-3.5" />
                    </Link>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      <section>
        <div className="flex items-baseline justify-between border-b pb-2.5">
          <h2 className="text-row font-semibold">Changed files</h2>
          {!diff.isPending && !diff.isError && files.length > 0 ? (
            <span className="text-meta text-muted-foreground">
              <span className="font-mono text-added">+{totalAdd}</span>{" "}
              <span className="font-mono text-removed">-{totalDel}</span> across {files.length}{" "}
              {files.length === 1 ? "file" : "files"}
            </span>
          ) : null}
        </div>
        {!changeId ? (
          <p className="border-b py-4 text-meta text-muted-foreground">
            No worktree diff yet. Start a session to track changed files.
          </p>
        ) : diff.isPending ? (
          <p role="status" className="border-b py-4 text-meta text-muted-foreground">
            Loading changed files…
          </p>
        ) : diff.isError ? (
          <div className="flex items-center justify-between gap-3 border-b py-4">
            <p role="alert" className="text-meta text-destructive">
              Could not load diff: {diff.error.message}
            </p>
            <Button variant="outline" size="sm" onClick={() => void diff.refetch()}>
              Retry
            </Button>
          </div>
        ) : files.length === 0 ? (
          <p className="border-b py-4 text-meta text-muted-foreground">No changed files yet.</p>
        ) : (
          <div className="divide-y border-b">
            {files.map((file) => (
              <div
                key={file.path}
                className="flex items-center justify-between gap-4 py-3 text-row"
              >
                {primaryRow ? (
                  <Link
                    to="/sessions/$sessionId/$view"
                    params={{ sessionId: primaryRow.id, view: "change" }}
                    search={sessionSearch}
                    className="min-w-0 truncate font-mono text-meta text-foreground hover:text-info hover:underline"
                  >
                    {file.path}
                  </Link>
                ) : (
                  <span className="min-w-0 truncate font-mono text-meta text-foreground">
                    {file.path}
                  </span>
                )}
                <span className="shrink-0 font-mono text-2xs">
                  <span className="text-added">+{file.additions}</span>{" "}
                  <span className="text-removed">-{file.deletions}</span>
                </span>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
