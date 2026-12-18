import type { MapBug, MapChange, MapFeature } from "@mend/domain/workbench";
import { Button, buttonVariants } from "@mend/ui/components/ui/button";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from "@mend/ui/components/ui/sheet";
import { skipToken, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { ArrowRightIcon, FileCode2Icon, TerminalIcon, WrenchIcon } from "lucide-react";

import type { ProjectDetailDto } from "#/lib/api";
import type { ProjectSessionRow } from "#/lib/project-sessions";
import { sessionLink } from "#/lib/session-sheet";
import { useTRPC } from "#/lib/trpc";

import type { Decision } from "./check-review.tsx";
import { LiveCheckSection } from "./evidence.tsx";
import { date, summarizeAgentCheckedItems } from "./model.ts";
import type { RunCheck } from "./preview.tsx";
import type { SeekRequest } from "./walkthrough-player.tsx";

/** On-demand 560px right side sheet for Live check / Walkthrough / Run log playback and review. */
export function WalkthroughSideSheet({
  open,
  onOpenChange,
  title,
  targetName,
  subject,
  contextIssue,
  bugs,
  sessions,
  rows,
  detail,
  review,
  check,
  seekRequest,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  targetName: string | undefined;
  subject: MapChange | MapFeature | undefined;
  contextIssue: string | null;
  bugs: readonly MapBug[];
  sessions: readonly ProjectSessionRow[];
  rows: readonly ProjectSessionRow[];
  detail: ProjectDetailDto;
  review: (d: Decision) => void;
  check: RunCheck | undefined;
  seekRequest?: SeekRequest | null | undefined;
}) {
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="right" size="lg" className="gap-0 p-0">
        <SheetHeader className="border-b px-5 py-3.5 pr-12">
          <SheetTitle className="text-lead font-semibold">
            {title}
            {targetName ? (
              <span className="ml-2 font-mono text-meta font-normal text-muted-foreground">
                {targetName}
              </span>
            ) : null}
          </SheetTitle>
          <SheetDescription className="sr-only">
            Recorded walkthrough, run log, and live check controls.
          </SheetDescription>
        </SheetHeader>
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          <LiveCheckSection
            title={title}
            seekRequest={seekRequest}
            contextIssue={contextIssue}
            subject={subject}
            targetName={targetName}
            bugs={bugs}
            sessions={sessions}
            review={review}
            rows={rows}
            detail={detail}
            check={check}
          />
        </div>
        {check && targetName ? (
          <SheetFooter className="border-t px-5 py-3">
            <Button variant="outline" onClick={() => onOpenChange(false)}>
              Close
            </Button>
            <Button onClick={() => check()}>Re-run live check</Button>
          </SheetFooter>
        ) : null}
      </SheetContent>
    </Sheet>
  );
}

/**
 * Step 2 of the Waiting-on-you escalation ladder: inspect the files, commands, and diff an agent
 * checked before asking, without leaving the Change sheet.
 */
export function AgentEvidenceSideSheet({
  open,
  onOpenChange,
  session,
  changeId,
  agentLabel,
  sessionSearch,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  session: ProjectSessionRow;
  changeId: string | null;
  agentLabel: string;
  sessionSearch?: { readonly fromChange?: string; readonly fromProject?: string };
}) {
  const trpc = useTRPC();
  const history = useQuery(
    trpc.sessions.historyItems.queryOptions(
      open ? { id: session.id, cursor: null, limit: 60 } : skipToken,
    ),
  );
  const diff = useQuery(
    trpc.changes.diff.queryOptions(open && changeId ? { id: changeId } : skipToken),
  );
  const checked =
    history.isPending || history.isError ? [] : summarizeAgentCheckedItems(history.data.items);
  const files = diff.isPending || diff.isError ? [] : diff.data.files;

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="right" size="lg" className="gap-0 p-0">
        <SheetHeader className="border-b px-5 py-3.5 pr-12">
          <SheetTitle className="text-lead font-semibold">What {agentLabel} checked</SheetTitle>
          <SheetDescription className="text-meta text-muted-foreground">
            Recent reads, commands, and file edits from {session.title}
          </SheetDescription>
        </SheetHeader>
        <div className="min-h-0 flex-1 space-y-6 overflow-y-auto px-5 py-4">
          <section>
            <div className="flex items-baseline justify-between border-b pb-2">
              <h3 className="text-row font-semibold">Recent checks and callsites</h3>
              {!history.isPending && !history.isError && (
                <span className="text-meta text-muted-foreground">{checked.length} items</span>
              )}
            </div>
            {history.isPending ? (
              <p role="status" className="py-4 text-meta text-muted-foreground">
                Loading session activity…
              </p>
            ) : history.isError ? (
              <div className="grid gap-2 py-4">
                <p role="alert" className="text-meta text-destructive">
                  Could not load session activity: {history.error.message}
                </p>
                <Button
                  variant="outline"
                  size="sm"
                  className="w-fit"
                  onClick={() => void history.refetch()}
                >
                  Retry
                </Button>
              </div>
            ) : checked.length === 0 ? (
              <p className="py-4 text-meta text-muted-foreground">
                No file edits or tool calls recorded before this question.
              </p>
            ) : (
              <div className="divide-y">
                {checked.map((entry) => (
                  <div key={entry.id} className="flex items-start gap-2.5 py-3">
                    <span className="mt-0.5 shrink-0 text-muted-foreground">
                      {entry.kind === "file" ? (
                        <FileCode2Icon className="size-3.5" />
                      ) : entry.kind === "command" ? (
                        <TerminalIcon className="size-3.5" />
                      ) : (
                        <WrenchIcon className="size-3.5" />
                      )}
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="truncate font-mono text-meta text-foreground">
                        {entry.label}
                      </div>
                      {entry.detail ? (
                        <div className="mt-0.5 line-clamp-2 text-meta text-muted-foreground">
                          {entry.detail}
                        </div>
                      ) : null}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>

          {changeId ? (
            <section>
              <div className="flex items-baseline justify-between border-b pb-2">
                <h3 className="text-row font-semibold">Current diff</h3>
                {!diff.isPending && !diff.isError && (
                  <span className="text-meta text-muted-foreground">
                    {files.length} {files.length === 1 ? "file" : "files"}
                  </span>
                )}
              </div>
              {diff.isPending ? (
                <p role="status" className="py-4 text-meta text-muted-foreground">
                  Loading diff…
                </p>
              ) : diff.isError ? (
                <p role="alert" className="py-4 text-meta text-destructive">
                  Could not load diff: {diff.error.message}
                </p>
              ) : files.length === 0 ? (
                <p className="py-4 text-meta text-muted-foreground">No files changed yet.</p>
              ) : (
                <div className="divide-y">
                  {files.slice(0, 12).map((file) => (
                    <div
                      key={file.path}
                      className="flex items-center justify-between gap-3 py-2.5 text-meta"
                    >
                      <span className="min-w-0 truncate font-mono text-foreground">
                        {file.path}
                      </span>
                      <span className="shrink-0 font-mono text-2xs">
                        <span className="text-added">+{file.additions}</span>{" "}
                        <span className="text-removed">-{file.deletions}</span>
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </section>
          ) : null}
        </div>
        <SheetFooter className="border-t px-5 py-3 sm:justify-between">
          <Link
            {...sessionLink(session.id)}
            {...(sessionSearch ? { search: sessionSearch } : {})}
            className={buttonVariants({ variant: "outline" })}
          >
            Open full session
            <ArrowRightIcon className="size-3.5" />
          </Link>
          <Button onClick={() => onOpenChange(false)}>Back to question</Button>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}

/** On-demand side sheet for inspecting a review verdict or test/review session note. */
export function ReviewNotesSideSheet({
  open,
  onOpenChange,
  title,
  session,
  verdict,
  verdictBy,
  verdictAt,
  verdictNote,
  sessionSearch,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  session: ProjectSessionRow | undefined;
  verdict: string | null;
  verdictBy: string | null;
  verdictAt: number | null;
  verdictNote: string | null;
  sessionSearch?: { readonly fromChange?: string; readonly fromProject?: string };
}) {
  const trpc = useTRPC();
  const history = useQuery(
    trpc.sessions.historyItems.queryOptions(
      open && session ? { id: session.id, cursor: null, limit: 40 } : skipToken,
    ),
  );
  const assistantNotes =
    history.isPending || history.isError
      ? []
      : history.data.items
          .filter((item) => item.kind === "assistant-message" && item.text?.trim())
          .slice(-4);

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="right" size="lg" className="gap-0 p-0">
        <SheetHeader className="border-b px-5 py-3.5 pr-12">
          <SheetTitle className="text-lead font-semibold">{title}</SheetTitle>
          <SheetDescription className="text-meta text-muted-foreground">
            {verdict
              ? [verdict, verdictBy, verdictAt ? date(verdictAt) : null].filter(Boolean).join(" · ")
              : session
                ? [session.agent, session.model, session.status.word].filter(Boolean).join(" · ")
                : "No verification notes recorded yet."}
          </SheetDescription>
        </SheetHeader>
        <div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-5 py-4">
          {verdictNote ? (
            <section className="space-y-1.5 border-b pb-4">
              <h3 className="text-row font-semibold">Review note</h3>
              <p className="whitespace-pre-wrap text-prose text-foreground-2">{verdictNote}</p>
            </section>
          ) : null}
          {session ? (
            <section className="space-y-3">
              <h3 className="text-row font-semibold">Latest session output</h3>
              {history.isPending ? (
                <p role="status" className="text-meta text-muted-foreground">
                  Loading output…
                </p>
              ) : history.isError ? (
                <p role="alert" className="text-meta text-destructive">
                  Could not load output: {history.error.message}
                </p>
              ) : assistantNotes.length === 0 ? (
                <p className="text-meta text-muted-foreground">
                  No written summary in this session yet.
                </p>
              ) : (
                <div className="divide-y">
                  {assistantNotes.map((item) => (
                    <p
                      key={item.id}
                      className="py-3 whitespace-pre-wrap text-prose text-foreground-2"
                    >
                      {item.text}
                    </p>
                  ))}
                </div>
              )}
            </section>
          ) : (
            <p className="text-meta text-muted-foreground">
              Run a verification or review session to capture findings here.
            </p>
          )}
        </div>
        <SheetFooter className="border-t px-5 py-3 sm:justify-between">
          {session ? (
            <Link
              {...sessionLink(session.id)}
              {...(sessionSearch ? { search: sessionSearch } : {})}
              className={buttonVariants({ variant: "outline" })}
            >
              Open session
              <ArrowRightIcon className="size-3.5" />
            </Link>
          ) : (
            <span />
          )}
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Close
          </Button>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}
