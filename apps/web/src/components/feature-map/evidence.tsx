import type { MapChange, MapFeature, MapBug } from "@mend/domain/workbench";
import { Lump } from "@mend/ui/components/lump";
import { Button } from "@mend/ui/components/ui/button";
import { skipToken, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  ArrowUpRightIcon,
  ChevronRightIcon,
  MonitorIcon,
  PlayIcon,
  TerminalIcon,
} from "lucide-react";
import { useState } from "react";

import { ProofArtifactDialog } from "#/components/change/change-proof-artifacts";
import { ChangeSize } from "#/components/project/sessions-tab";
import type { ProjectDetailDto } from "#/lib/api";
import type { ProjectSessionRow } from "#/lib/project-sessions";
import { sessionLink } from "#/lib/session-sheet";
import { useTRPC } from "#/lib/trpc";

import { CheckReview, type Decision } from "./check-review.tsx";
import {
  changePullRequests,
  checkRevisionIssue,
  checkTargetChanged,
  closingCheckRange,
  date,
  featureKind,
  pullRequestName,
  pullRequestsOf,
  selectPrimaryCheckArtifact,
} from "./model.ts";
import { PreviewActions, ProjectPreview, type RunCheck } from "./preview.tsx";
import { RunLogPlayer } from "./run-log-player.tsx";
import { WalkthroughPlayer, type SeekRequest } from "./walkthrough-player.tsx";

export function SessionLine({ row }: { row: ProjectSessionRow }) {
  return (
    <Link
      {...sessionLink(row.id)}
      target="_blank"
      className="flex items-center gap-3 border-t py-3 hover:bg-muted"
    >
      <Lump status={row.status.lump} pr={row.status.pr} />
      <span className="grid min-w-0 flex-1 gap-1">
        <strong className="truncate font-medium">{row.title}</strong>
        <span className="text-meta text-muted-foreground">
          {[row.agent, row.model, row.status.word, date(row.updatedAt.getTime())]
            .filter(Boolean)
            .join(" · ")}
        </span>
      </span>
      <ChangeSize row={row} />
      <ChevronRightIcon className="size-4 text-muted-foreground" />
    </Link>
  );
}

interface ReviewProps {
  contextIssue: string | null;
  subject: MapChange | MapFeature | undefined;
  targetName: string | undefined;
  bugs: readonly MapBug[];
  review: (d: Decision) => void;
}
export function SessionsSection({
  subject,
  rows,
  detail,
  title = "Sessions",
}: {
  subject: MapChange | MapFeature | undefined;
  rows: readonly ProjectSessionRow[];
  detail: ProjectDetailDto;
  title?: string;
}) {
  const targets = rows.filter((r, i) => rows.findIndex((o) => o.worktreeId === r.worktreeId) === i);
  const pulls = detail.worktreeAnnotations.flatMap((a) =>
    targets.some((t) => t.worktreeId === a.worktreeId) ? pullRequestsOf(a) : [],
  );
  return (
    <section className="min-w-0">
      <div className="mb-2 flex items-center justify-between gap-2">
        <h3 className="font-semibold">{title}</h3>
        {(rows.length > 0 || pulls.length > 0) && (
          <span className="text-meta text-muted-foreground">{rows.length + pulls.length}</span>
        )}
      </div>
      {rows.length === 0 ? (
        <p className="border-t py-3 text-muted-foreground">No sessions linked yet.</p>
      ) : (
        rows.map((r) => {
          const attempt =
            subject && "goal" in subject
              ? subject.attempts.find((a) => a.session === r.id)
              : undefined;
          const label =
            attempt && subject && "goal" in subject
              ? subject.steps[attempt.step]?.sessions[attempt.slot]?.name
              : undefined;
          return (
            <div key={r.id} className="flex items-center gap-2">
              <div className="min-w-0 flex-1">
                <SessionLine row={label ? { ...r, title: label } : r} />
              </div>
              {changePullRequests(detail, r.worktreeId).map((pr) => (
                <a
                  key={pr.url}
                  href={pr.url}
                  target="_blank"
                  rel="noreferrer"
                  className="text-meta text-info hover:underline"
                >
                  {pullRequestName(pr)}
                </a>
              ))}
            </div>
          );
        })
      )}
      {pulls.length > 0 && (
        <>
          <h4 className="mt-4 mb-2 font-semibold">Pull requests</h4>
          {pulls.map((p) => (
            <a
              target="_blank"
              rel="noreferrer"
              className="flex items-center gap-2 border-t py-3 hover:text-info"
              key={p.url}
              href={p.url}
            >
              {p.repository ?? detail.project.name} #{p.number}
              <span className="ml-auto text-muted-foreground">{p.state}</span>
              <ArrowUpRightIcon className="size-4" />
            </a>
          ))}
        </>
      )}
      {targets
        .filter((r) => r.changeId)
        .map((r) => (
          <Link
            className="flex items-center justify-between border-t py-3 text-info hover:underline"
            key={r.id}
            to="/changes/$changeId"
            params={{ changeId: r.changeId ?? "" }}
            target="_blank"
          >
            Review {r.worktree}
            <ArrowUpRightIcon className="size-4" />
          </Link>
        ))}
    </section>
  );
}

export function LiveCheckSection({
  subject,
  contextIssue,
  targetName,
  bugs,
  review,
  sessions,
  rows,
  detail,
  check,
  seekRequest,
  title = "Last live check",
}: {
  sessions: readonly ProjectSessionRow[];
  rows: readonly ProjectSessionRow[];
  detail: ProjectDetailDto;
  check: RunCheck | undefined;
  seekRequest?: SeekRequest | null | undefined;
  title?: string;
} & ReviewProps) {
  const last = subject?.checks?.at(-1);
  const checkSession = sessions.find((r) => r.id === last?.session);
  const targets = rows.filter((r, i) => rows.findIndex((o) => o.worktreeId === r.worktreeId) === i);
  const target =
    subject && "worktree" in subject
      ? targets.find((t) => t.worktreeId === subject.worktree)
      : checkSession;
  return (
    <section className="min-w-0">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <h3 id="feature-live-check" tabIndex={-1} className="font-semibold">
          {title}
        </h3>
        <span className="truncate font-mono text-meta text-muted-foreground">
          {targetName ?? "No target"}
        </span>
      </div>
      {target ? (
        <Observations
          key={last?.key ?? target.worktreeId}
          sessions={sessions}
          contextIssue={contextIssue}
          subject={subject}
          targetName={targetName}
          bugs={bugs}
          review={review}
          row={target}
          check={check}
          seekRequest={seekRequest}
          request={last}
          session={checkSession}
        />
      ) : last?.runLog ? (
        <div className="grid gap-3 border-t py-3">
          <RunLogPlayer runLog={last.runLog} />
          <div className="flex flex-wrap items-center justify-between gap-2 text-meta text-muted-foreground">
            <span>
              {last.review
                ? `${last.review.verdict} · ${last.review.by} · ${date(last.review.at)}`
                : `Recorded · ${date(last.at)}`}
            </span>
            {targetName && check && (
              <Button variant="outline" size="sm" onClick={() => check()}>
                Run live check
              </Button>
            )}
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t py-3 text-muted-foreground">
          <span>
            {last
              ? last.session
                ? "Check session unavailable."
                : "Start unconfirmed."
              : "No live check yet."}
          </span>
          {targetName && check && (
            <Button variant="outline" onClick={() => check()}>
              {last ? "Retry live check" : "Run live check"}
            </Button>
          )}
        </div>
      )}
      {subject && !("worktree" in subject) && !target && (
        <ProjectPreview
          rows={targets}
          sessions={sessions}
          editable={detail.capabilities.manage}
          project={detail.project.id}
          branch={detail.project.defaultBranch}
        />
      )}
    </section>
  );
}

export function Evidence(
  props: {
    sessions: readonly ProjectSessionRow[];
    rows: readonly ProjectSessionRow[];
    detail: ProjectDetailDto;
    check: RunCheck | undefined;
  } & ReviewProps,
) {
  return (
    <div className="grid min-w-0 gap-6 border-t py-5 lg:grid-cols-2 lg:gap-9">
      <SessionsSection subject={props.subject} rows={props.rows} detail={props.detail} />
      <LiveCheckSection {...props} />
    </div>
  );
}

function formatDuration(durationMs: number): string {
  const totalSeconds = Math.max(0, Math.round(durationMs / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

/** Compact verification & recording strip for the map's floating Quick-peek card. */
export function QuickPeekCheckStrip({
  subject,
  sessions,
  targetName,
  contextIssue,
  onOpen,
}: {
  subject: MapChange | MapFeature | undefined;
  sessions: readonly ProjectSessionRow[];
  targetName: string | undefined;
  contextIssue: string | null;
  onOpen: () => void;
}) {
  const last = subject?.checks?.at(-1);
  const checkSession = sessions.find((r) => r.id === last?.session);
  const { latest, staleReason, pending } = useCheckEvidence(
    checkSession,
    subject,
    targetName,
    contextIssue,
    checkSession,
  );
  if (!last && !latest) return null;
  const capture = latest?.artifact.capture;
  const runLog = capture?._tag === "RunLog" ? capture : last?.runLog;
  const isVideo = capture?._tag === "Video" && latest?.mediaPath;
  const isImage = capture?._tag === "Screenshot" && latest?.mediaPath;
  const videoChapters = capture?._tag === "Video" ? (capture.chapters ?? last?.chapters ?? []) : [];
  const runLogPassed = runLog ? runLog.steps.filter((s) => s.status === "ok").length : 0;
  const runLogOk = runLog
    ? runLog.exitCode === 0 && runLog.steps.every((s) => s.status !== "fail")
    : false;
  const statusLabel = pending
    ? "Checking status…"
    : staleReason
      ? "Stale"
      : last?.review?.verdict
        ? last.review.verdict
        : runLog
          ? runLogOk
            ? `Passed · ${runLogPassed}/${runLog.steps.length} assertions`
            : `Failed · exit ${runLog.exitCode}`
          : latest
            ? "Observed"
            : "Recorded";
  return (
    <button
      type="button"
      onClick={onOpen}
      className="flex w-full items-center gap-3 rounded-lg border bg-muted/40 p-2 text-left transition-colors hover:bg-muted"
    >
      {(isVideo || isImage) && latest?.mediaPath ? (
        <span className="relative flex h-12 w-20 shrink-0 items-center justify-center overflow-hidden rounded-md border bg-background">
          {isVideo ? (
            <>
              <video
                muted
                playsInline
                preload="metadata"
                src={`${latest.mediaPath}#t=0.001`}
                className="size-full object-cover"
              />
              <span className="absolute inset-0 grid place-items-center bg-scrim/40 text-primary-foreground">
                <PlayIcon className="size-4 fill-current" />
              </span>
            </>
          ) : (
            <img src={latest.mediaPath} alt="" className="size-full object-cover" />
          )}
        </span>
      ) : (
        <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-md border bg-background text-muted-foreground">
          {runLog ? <TerminalIcon className="size-4" /> : <MonitorIcon className="size-4" />}
        </span>
      )}
      <span className="grid min-w-0 flex-1 gap-0.5">
        <span className="truncate font-medium">
          {isVideo
            ? "Latest walkthrough"
            : runLog
              ? "Run log"
              : latest
                ? latest.artifact.title
                : "Last live check"}
        </span>
        <span className="truncate text-meta text-muted-foreground">
          {[
            isVideo && capture._tag === "Video" ? formatDuration(capture.durationMs) : null,
            videoChapters.length > 0
              ? `${videoChapters.length} ${videoChapters.length === 1 ? "chapter" : "chapters"}`
              : null,
            runLog ? `${(runLog.durationMs / 1000).toFixed(1)}s` : null,
            statusLabel,
            last ? date(last.at) : null,
          ]
            .filter(Boolean)
            .join(" · ")}
        </span>
      </span>
      <ChevronRightIcon className="size-4 shrink-0 text-muted-foreground" />
    </button>
  );
}

function captureKindLabel(tag: string): string {
  if (tag === "Video") return "Video";
  if (tag === "Screenshot") return "Screenshot";
  if (tag === "RunLog") return "Run log";
  if (tag === "Recording") return "Recording";
  return "Note";
}

function capturesSummary(
  items: readonly { readonly artifact: { readonly capture: { readonly _tag: string } } }[],
): string {
  let videos = 0;
  let screenshots = 0;
  let runLogs = 0;
  for (const item of items) {
    const tag = item.artifact.capture._tag;
    if (tag === "Video") videos++;
    else if (tag === "Screenshot") screenshots++;
    else if (tag === "RunLog") runLogs++;
  }
  const parts = [
    videos > 0 ? `${videos} ${videos === 1 ? "video" : "videos"}` : null,
    screenshots > 0 ? `${screenshots} ${screenshots === 1 ? "screenshot" : "screenshots"}` : null,
    runLogs > 0 ? `${runLogs} ${runLogs === 1 ? "run log" : "run logs"}` : null,
  ].filter(Boolean);
  return parts.length > 0
    ? `All captures (${items.length}) · ${parts.join(" · ")}`
    : `All captures (${items.length})`;
}

/** The report and the visible check must use the same capture and revision rules. */
export function useCheckEvidence(
  row: ProjectSessionRow | undefined,
  subject: ReviewProps["subject"],
  targetName: string | undefined,
  contextIssue: string | null,
  checkSession: ProjectSessionRow | undefined,
) {
  const request = subject?.checks?.at(-1);
  const trpc = useTRPC();
  const tree = useQuery(
    trpc.worktrees.detail.queryOptions(
      { id: row?.worktreeId ?? "" },
      { enabled: !!row, refetchInterval: 30000 },
    ),
  );
  const proofs = useQuery(
    trpc.changes.proofArtifacts.queryOptions(
      { changeId: row?.changeId ?? "" },
      { enabled: !!row?.changeId, refetchInterval: 15000 },
    ),
  );
  const items =
    proofs.isPending || proofs.isError
      ? []
      : proofs.data.toSorted(
          (a, b) => b.artifact.observedFrom.getTime() - a.artifact.observedFrom.getTime(),
        );
  const matching = request
    ? items.filter((item) => request.session && item.artifact.sessionId === request.session)
    : items;
  const preferRunLog =
    subject && !("worktree" in subject)
      ? ["worker", "cli", "api", "library"].includes(featureKind(subject) ?? "")
      : false;
  const latest = selectPrimaryCheckArtifact(matching, preferRunLog);
  const source = latest?.artifact.source;
  const checkpoint = tree.isPending || tree.isError ? undefined : tree.data.checkpoints.at(-1);
  const compare = closingCheckRange(
    request?.session,
    source?._tag === "Checkpoint" ? source.checkpointId : undefined,
    tree.data?.checkpoints.at(-2),
    checkpoint,
    tree.data?.checkpoints,
  );
  const files = useQuery(
    trpc.worktrees.sliceFiles.queryOptions(compare ? { ...compare, across: true } : skipToken, {
      staleTime: Number.POSITIVE_INFINITY,
    }),
  );
  const expiry = subject && "goal" in subject ? subject.expiryHours : 0;
  const staleReason =
    subject && checkTargetChanged(subject, targetName, checkSession)
      ? "The target changed."
      : contextIssue
        ? contextIssue
        : expiry && request && Date.now() - request.at >= expiry * 3600000
          ? "The review period expired."
          : !checkpoint || checkpoint.unconfirmed
            ? "The current checkpoint cannot be confirmed."
            : source?._tag !== "Checkpoint"
              ? "The tested revision is unknown."
              : checkRevisionIssue(
                  source.checkpointId === checkpoint.id,
                  !compare || files.isError || files.isPending ? undefined : files.data,
                );
  return {
    proofs,
    items,
    latest,
    source,
    checkpoint,
    staleReason,
    pending:
      !!row &&
      (tree.isPending || (!!row.changeId && proofs.isPending) || (!!compare && files.isPending)),
  };
}

function Observations({
  subject,
  contextIssue,
  targetName,
  bugs,
  review,
  sessions,
  request,
  session,
  row,
  check,
  seekRequest,
}: {
  sessions: readonly ProjectSessionRow[];
  request: NonNullable<MapChange["checks"]>[number] | undefined;
  session: ProjectSessionRow | undefined;
  row: ProjectSessionRow;
  check: RunCheck | undefined;
  seekRequest?: SeekRequest | null | undefined;
} & ReviewProps) {
  const [open, setOpen] = useState("");
  const { proofs, items, latest, source, checkpoint, staleReason } = useCheckEvidence(
    row,
    subject,
    targetName,
    contextIssue,
    session,
  );
  const running = session && ["run", "wait"].includes(session.status.lump);
  const selected = items.find((v) => v.artifact.id === open);
  const stale = !!staleReason;
  const capture = latest?.artifact.capture;
  return (
    <div className="grid min-w-0 gap-3 border-t py-3">
      {request && (
        <p className="flex flex-wrap gap-2 text-muted-foreground">
          {!request.session
            ? "Start unconfirmed"
            : !session
              ? "Session unavailable"
              : session.status.lump === "fail"
                ? "Failed"
                : running
                  ? session.status.word
                  : !latest
                    ? "Incomplete"
                    : "Check session"}{" "}
          · {date(request.at)}{" "}
          {running && " · " + Math.max(0, Math.floor((Date.now() - request.at) / 60000)) + " min"}
          {session && (
            <Link {...sessionLink(session.id)} target="_blank" className="text-primary">
              Open session
            </Link>
          )}
        </p>
      )}
      {request?.review && (
        <p>
          {stale ? "Stale · " : ""}
          {request.review.verdict} · {request.review.by} · {date(request.review.at)}
          <br />
          {request.review.note} {staleReason}
        </p>
      )}
      {request?.session && session && !request.review && !running && check && (
        <CheckReview
          checkpoint={checkpoint?.id ?? "Unknown"}
          session={session.id}
          bugs={bugs.filter(
            (b) => request.reports?.includes(b.id) && (b.history.at(-1)?.at ?? 0) <= request.at,
          )}
          review={review}
          allowPass={
            !stale &&
            !!latest &&
            (!!latest.mediaPath || capture?._tag === "RunLog") &&
            ["idle", "done"].includes(session.status.lump)
          }
        />
      )}
      {subject?.checks
        ?.slice(0, -1)
        .toReversed()
        .map((c) => (
          <p key={c.key} className="text-meta text-muted-foreground">
            Previous · {c.review?.verdict ?? "Unreviewed"} · {c.target} · {date(c.at)}{" "}
            {c.session && (
              <Link className="text-primary" {...sessionLink(c.session)} target="_blank">
                Open session
              </Link>
            )}
          </p>
        ))}
      {row.changeId && proofs.isError ? (
        <Button variant="outline" onClick={() => void proofs.refetch()}>
          Retry loading captures
        </Button>
      ) : row.changeId && proofs.isPending ? (
        "Loading captures…"
      ) : latest ? (
        <>
          <p>
            {capture?._tag === "NotCaptured"
              ? "Incomplete"
              : capture?._tag === "Recording"
                ? "Recording"
                : stale
                  ? "Stale"
                  : "Observed"}{" "}
            · {date(latest.artifact.observedFrom.getTime())}
          </p>
          <p className="text-meta text-muted-foreground">
            {capture?._tag === "NotCaptured"
              ? capture.reason
              : source?._tag === "Checkpoint"
                ? "Checkpoint " +
                  source.ordinal +
                  (stale
                    ? ". " + staleReason
                    : checkpoint
                      ? (source.checkpointId !== checkpoint.id
                          ? " · Files match checkpoint " + checkpoint.ordinal + "."
                          : ". Latest checkpoint.") +
                        (request?.review ? "" : " Live state unverified.")
                      : ". Current checkpoint unavailable.")
                : "Current revision unknown."}
          </p>
        </>
      ) : (
        <p className="text-muted-foreground">
          {request ? "No capture for this attempt." : "No live check"}
        </p>
      )}
      <PreviewActions
        row={row}
        sessions={sessions}
        check={check}
        running={!!running}
        retry={!!request && !latest}
        report={latest ? () => setOpen(latest.artifact.id) : undefined}
        interactiveMedia={
          capture?._tag === "RunLog" ||
          Boolean(request?.runLog) ||
          Boolean(latest?.mediaPath && capture?._tag === "Video")
        }
      >
        {capture?._tag === "RunLog" ? (
          <RunLogPlayer runLog={capture} className="w-full text-left" />
        ) : request?.runLog ? (
          <RunLogPlayer runLog={request.runLog} className="w-full text-left" />
        ) : latest?.mediaPath ? (
          capture?._tag === "Video" ? (
            (capture.chapters ?? request?.chapters ?? []).length > 0 ? (
              <WalkthroughPlayer
                src={`${latest.mediaPath}#t=0.001`}
                title={latest.artifact.title}
                durationMs={capture.durationMs}
                chapters={capture.chapters ?? request?.chapters}
                seekRequest={seekRequest}
                className="w-full text-left"
              />
            ) : (
              <video
                controls
                playsInline
                preload="metadata"
                aria-label={latest.artifact.title}
                src={`${latest.mediaPath}#t=0.001`}
                className="max-h-72 w-full rounded-lg border bg-background object-contain"
              >
                <track kind="captions" />
              </video>
            )
          ) : (
            <button
              type="button"
              className="w-full"
              aria-label="Open capture"
              onClick={() => setOpen(latest.artifact.id)}
            >
              <img
                className="max-h-64 w-full object-contain"
                src={latest.mediaPath}
                alt={latest.artifact.title}
              />
            </button>
          )
        ) : (
          <MonitorIcon className="size-6 text-muted-foreground" />
        )}
      </PreviewActions>
      {items.length > 1 && (
        <details className="min-w-0 rounded-lg border bg-muted/20">
          <summary className="cursor-pointer px-3 py-2 text-meta font-medium text-foreground select-none hover:bg-muted/40">
            {capturesSummary(items)}
          </summary>
          <div className="divide-y border-t">
            {items.map((item) => (
              <button
                type="button"
                className="flex w-full min-w-0 items-center justify-between gap-2 px-3 py-2 text-left text-meta hover:bg-muted/40"
                key={item.artifact.id}
                onClick={() => setOpen(item.artifact.id)}
              >
                <span className="flex min-w-0 items-center gap-2">
                  <span className="shrink-0 rounded border bg-background px-1.5 py-0.5 font-mono text-2xs text-muted-foreground">
                    {captureKindLabel(item.artifact.capture._tag)}
                  </span>
                  <span className="min-w-0 truncate text-foreground">{item.artifact.title}</span>
                </span>
                <span className="shrink-0 text-primary">View artifact</span>
              </button>
            ))}
          </div>
        </details>
      )}
      {selected && <ProofArtifactDialog view={selected} onClose={() => setOpen("")} />}
    </div>
  );
}
