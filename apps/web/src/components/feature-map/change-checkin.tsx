import {
  checkContextIssue,
  isUnstartedPlan,
  type ExternalIssue,
  type FeatureMapSnapshot,
  type MapBug,
  type MapFeature,
} from "@mend/domain/workbench";
import { Button } from "@mend/ui/components/ui/button";
import { cn } from "@mend/ui/lib/utils";
import { skipToken, useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  ArrowRightIcon,
  ArrowUpIcon,
  ArrowUpRightIcon,
  ClockIcon,
  GitBranchIcon,
  GitPullRequestIcon,
  LayersIcon,
  PlayIcon,
  ShieldCheckIcon,
  TerminalIcon,
} from "lucide-react";
import { Fragment, useState } from "react";

import type { ProjectDetailDto } from "#/lib/api";
import type { ProjectSessionRow } from "#/lib/project-sessions";
import { sessionLink } from "#/lib/session-sheet";
import { useTRPC } from "#/lib/trpc";

import { Answer } from "./answer.tsx";
import { Attachments } from "./attachments.tsx";
import {
  AgentEvidenceSideSheet,
  ReviewNotesSideSheet,
  WalkthroughSideSheet,
} from "./change-sheets.tsx";
import type { Decision } from "./check-review.tsx";
import type { Destination, FormRequest } from "./editor.tsx";
import { useCheckEvidence } from "./evidence.tsx";
import {
  changePullRequests,
  deriveChangeVerification,
  featureKind,
  featureSpecs,
  isOpen,
  pullRequestName,
  shortId,
  type FeatureWorkContext,
  type Progress,
} from "./model.ts";
import type { RunCheck } from "./preview.tsx";
import type { SeekRequest } from "./walkthrough-player.tsx";

function formatClipDuration(durationMs: number | null): string | null {
  if (durationMs === null || durationMs <= 0) return null;
  const totalSeconds = Math.max(1, Math.round(durationMs / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

/**
 * The 100x/day Change Check-in Sheet (Doop "Changes · Check-in" frames 1, 2, 3, 5, 10, 11, 12).
 *
 * One centered 704px column on the sheet:
 * - Tier 1 visible: title, feature/issue/PR links, 1-line summary, conditional upstream notice,
 *   3 factual Verification hairline rows (Tests, Independent review, Live/Runtime check), and a
 *   single quiet Machinery row.
 * - Tier 2 on demand: Walkthrough/Evidence/Review 560px side sheets + the single raised bottom
 *   floating card (holding the agent's question when Waiting on you, else a quiet steer/ask bar).
 * - Tier 3 one click away: Inspect sessions & diff sub-view + Feature context page.
 */
export function ChangeCheckIn({
  progress,
  feature,
  snapshot,
  detail,
  rows,
  knownBugs,
  externalIssues,
  workContext,
  targetName,
  viewerId,
  editable,
  busy,
  walkthroughOpen,
  setWalkthroughOpen,
  walkthroughSeek,
  onGo,
  onEdit,
  onAccept,
  onCheck,
  onReview,
}: {
  progress: Progress;
  feature: MapFeature | undefined;
  snapshot: FeatureMapSnapshot;
  detail: ProjectDetailDto;
  rows: readonly ProjectSessionRow[];
  knownBugs: readonly MapBug[];
  externalIssues: readonly ExternalIssue[];
  workContext: FeatureWorkContext | undefined;
  targetName: string | undefined;
  viewerId: string;
  editable: boolean;
  busy: boolean;
  walkthroughOpen: boolean;
  setWalkthroughOpen: (open: boolean) => void;
  walkthroughSeek: SeekRequest | null;
  onGo: (to: Destination, replace?: boolean) => void;
  onEdit: (request: FormRequest) => void;
  onAccept: () => void;
  onCheck: RunCheck | undefined;
  onReview: (d: Decision) => void;
}) {
  const trpc = useTRPC();
  const { map } = snapshot;
  const c = progress.change;
  const linked = progress.linked;
  const primaryRow = linked.find((r) => r.worktreeId === c.worktree) ?? linked[0];
  const changeId = primaryRow?.changeId ?? null;
  const pulls = changePullRequests(detail, c.worktree);
  const lastCheck = c.checks?.at(-1);
  const checkSession = rows.find((r) => r.id === lastCheck?.session);
  const checkTargetRow = primaryRow ?? checkSession;
  const contextIssue = lastCheck ? checkContextIssue(lastCheck, snapshot.context, map.bugs) : null;
  const evidence = useCheckEvidence(checkTargetRow, c, targetName, contextIssue, checkSession);
  const capture = evidence.latest?.artifact.capture;
  const runLog = capture?._tag === "RunLog" ? capture : lastCheck?.runLog;
  const runLogPassed = runLog ? runLog.steps.filter((s) => s.status === "ok").length : 0;
  const runLogTotal = runLog ? runLog.steps.length : 0;
  const runLogFailed = runLog
    ? runLog.exitCode !== 0 || runLog.steps.some((s) => s.status === "fail")
    : false;
  const isNonUi = Boolean(
    runLog || (feature && ["worker", "cli", "api", "library"].includes(featureKind(feature) ?? "")),
  );
  const checkRunning = Boolean(checkSession && ["run", "wait"].includes(checkSession.status.lump));
  const chapters = capture?._tag === "Video" ? (capture.chapters ?? lastCheck?.chapters ?? []) : [];
  const durationLabel = capture?._tag === "Video" ? formatClipDuration(capture.durationMs) : null;

  const verificationRows = deriveChangeVerification(progress, {
    isNonUi,
    staleReason: evidence.staleReason,
    running: checkRunning,
    hasCapture: Boolean(evidence.latest || lastCheck?.runLog),
    captureKind: capture?._tag ?? (lastCheck?.runLog ? "RunLog" : null),
    durationMs: capture?._tag === "Video" ? capture.durationMs : null,
    chapterCount: chapters.length,
    checkpointOrdinal: evidence.source?._tag === "Checkpoint" ? evidence.source.ordinal : null,
    runLogPassed,
    runLogTotal,
    runLogFailed,
    lastCheckAt: lastCheck?.at ?? evidence.latest?.artifact.observedFrom.getTime() ?? null,
    targetName,
    verdict: lastCheck?.review?.verdict ?? null,
    verdictBy: lastCheck?.review?.by ?? null,
    verdictNote: lastCheck?.review?.note ?? null,
  });

  const stats = useQuery(
    trpc.changes.stats.queryOptions(changeId ? { id: changeId } : skipToken, {
      staleTime: 60_000,
    }),
  );

  // Locate a waiting session when the change needs a human answer.
  const waiting =
    progress.state === "Waiting on you"
      ? linked.find(
          (r) =>
            ["wait", "idle"].includes(r.status.lump) &&
            (!c.steps.length ||
              c.attempts.some(
                (a) => a.session === r.id && a.step === progress.index && a.slot === progress.slot,
              )),
        )
      : undefined;

  const [evidenceSheetOpen, setEvidenceSheetOpen] = useState(false);
  const [reviewSheet, setReviewSheet] = useState<{
    title: string;
    sessionId?: string;
  } | null>(null);

  // Bottom floating composer (steer active session when available).
  const steerTarget =
    linked.find((r) => ["run", "wait", "idle"].includes(r.status.lump)) ?? linked[0];
  const [draft, setDraft] = useState("");
  const [sendError, setSendError] = useState("");
  const [sentNote, setSentNote] = useState("");
  const sendMessage = useMutation(
    trpc.sessions.sendMessage.mutationOptions({
      onSuccess: () => {
        setDraft("");
        setSendError("");
        setSentNote(steerTarget ? `Sent to ${steerTarget.title}.` : "Sent.");
      },
      onError: (err) => setSendError(err.message),
    }),
  );

  const sessionSearch = { fromProject: detail.project.id, fromChange: c.id };
  const activeUpstream = workContext?.upstreamActive ?? [];
  const specs = feature ? featureSpecs(feature) : [];
  const contextParts = [
    specs[0]?.path ?? null,
    feature?.architecture?.flows?.length ? "user flows" : null,
    feature?.architecture?.schema ? "schema" : null,
    feature?.architecture?.stateMachines?.length ? "state machine" : null,
  ].filter((part): part is string => Boolean(part));

  const runningSessions = linked.filter((r) => ["run", "wait"].includes(r.status.lump));
  const runningAgent = runningSessions[0]?.agent;
  const nextSlot = c.steps[progress.index]?.sessions[progress.slot];
  const goalBody =
    c.goal !== c.title
      ? c.goal.startsWith(c.title + "\n")
        ? c.goal.slice(c.title.length).trim()
        : c.goal
      : "";

  const commitShort =
    evidence.checkpoint?.id?.slice(0, 7) ??
    feature?.architecture?.commit?.slice(0, 7) ??
    feature?.evidence?.commit?.slice(0, 7) ??
    null;

  function submitComposer() {
    const text = draft.trim();
    if (!text || !steerTarget || sendMessage.isPending) return;
    setSendError("");
    setSentNote("");
    const shouldResume = ["done", "fail", "stop"].includes(steerTarget.status.lump);
    sendMessage.mutate({
      id: steerTarget.id,
      input: text,
      clientMessageId: crypto.randomUUID(),
      ...(shouldResume ? { resume: true as const } : {}),
      expectedUserId: viewerId,
    });
  }

  return (
    <div className="mx-auto flex min-h-full w-full max-w-conversation flex-1 flex-col">
      {/* Header identity block */}
      <div className="grid gap-2">
        <h1 className="text-page font-semibold wrap-anywhere">{c.title}</h1>
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-meta text-muted-foreground">
          {feature ? (
            <button
              type="button"
              className="text-info hover:underline"
              onClick={() => onGo({ feature: feature.id }, true)}
            >
              {feature.name}
            </button>
          ) : (
            <span>No feature linked</span>
          )}
          {(knownBugs.length > 0 || externalIssues.length > 0) && (
            <>
              <span className="text-faint">·</span>
              <span className="inline-flex flex-wrap items-center gap-1.5">
                <span>Resolves</span>
                {knownBugs.map((bug, idx) => (
                  <span key={bug.id}>
                    {idx > 0 ? ", " : ""}
                    <button
                      type="button"
                      className="font-mono text-2xs text-info hover:underline"
                      onClick={() => onGo({ bug: bug.id })}
                    >
                      {shortId(map, bug)}
                    </button>
                  </span>
                ))}
                {externalIssues.map((issue, idx) => (
                  <span key={`${issue.source}:${issue.key}`}>
                    {knownBugs.length > 0 || idx > 0 ? ", " : ""}
                    {issue.url ? (
                      <a
                        href={issue.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="font-mono text-2xs text-info hover:underline"
                      >
                        {issue.key}
                      </a>
                    ) : (
                      <span className="font-mono text-2xs">{issue.key}</span>
                    )}
                  </span>
                ))}
              </span>
            </>
          )}
          {pulls.map((pr) => (
            <Fragment key={pr.url}>
              <span className="text-faint">·</span>
              <a
                href={pr.url}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 font-mono text-2xs text-info hover:underline"
              >
                <GitPullRequestIcon className="size-3" />
                {pullRequestName(pr)}
              </a>
            </Fragment>
          ))}
          {progress.state === "Waiting on you" && (
            <>
              <span className="text-faint">·</span>
              <span className="font-medium text-warning">Waiting on you</span>
            </>
          )}
          {progress.state === "Failed" && (
            <>
              <span className="text-faint">·</span>
              <span className="font-medium text-destructive">Failed</span>
            </>
          )}
        </div>
        {goalBody ? (
          <p className="pt-1 whitespace-pre-wrap text-prose text-foreground-2">{goalBody}</p>
        ) : null}
        <Attachments files={c.files} project={detail.project.id} />
      </div>

      {/* Conditional errors / queue / upstream notices (flat neutral band, never tinted) */}
      {c.launchError ? (
        <p role="alert" className="mt-4 text-meta text-destructive">
          {c.launchError}
        </p>
      ) : null}
      {progress.state === "Queued" ? (
        <div
          role="status"
          className="mt-4 flex items-center justify-between gap-3 rounded-lg border bg-band px-3.5 py-2.5 text-meta text-foreground-2"
        >
          <span>
            Queued {c.run?.retry ? (c.paused ? "to resume" : "to retry") : "to start"} · Waiting for{" "}
            {map.changes.find((ch) => ch.id === c.waitFor)?.title ?? targetName ?? "the worktree"}.
          </span>
        </div>
      ) : null}
      {activeUpstream.length > 0 ? (
        <div className="mt-4 flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-band px-3.5 py-2.5 text-meta text-foreground-2">
          <div className="flex min-w-0 items-center gap-2">
            <GitBranchIcon className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="min-w-0">
              Upstream{" "}
              {activeUpstream.map((u, idx) => (
                <span key={u.progress.change.id}>
                  {idx > 0 ? ", " : ""}
                  <span className="font-mono font-medium">{u.changeId}</span> is active on{" "}
                  <button
                    type="button"
                    className="text-info hover:underline"
                    onClick={() => onGo({ feature: u.feature.id, change: u.progress.change.id })}
                  >
                    {u.feature.name}
                  </button>
                </span>
              ))}
              .
            </span>
          </div>
          {activeUpstream[0] ? (
            <button
              type="button"
              className="shrink-0 font-medium text-info hover:underline"
              onClick={() =>
                onGo({
                  feature: activeUpstream[0]?.feature.id,
                  change: activeUpstream[0]?.progress.change.id,
                })
              }
            >
              View {activeUpstream[0].changeId}
            </button>
          ) : null}
        </div>
      ) : null}

      {/* Planned / unstarted workflow action strip (primary launch button lives in header) */}
      {editable && isUnstartedPlan(c) && nextSlot && !c.run ? (
        <div className="mt-5 flex flex-wrap items-center gap-2">
          <Button variant="outline" onClick={() => onEdit({ mode: "Edit plan", change: c.id })}>
            Edit plan
          </Button>
        </div>
      ) : null}

      {/* Verification hairline rows */}
      <section className="mt-7">
        <div className="flex items-baseline justify-between gap-2 border-b pb-2.5">
          <h2 className="text-row font-semibold text-foreground">Verification</h2>
          <span className="text-meta text-muted-foreground">
            {commitShort ? (
              <>
                Commit <span className="font-mono">{commitShort}</span> ·{" "}
              </>
            ) : null}
            {progress.state === "Waiting on you" ? "Paused in alignment" : progress.state}
          </span>
        </div>

        <div className="divide-y border-b">
          {verificationRows.map((row) => {
            const Icon =
              row.kind === "tests"
                ? TerminalIcon
                : row.kind === "review"
                  ? ShieldCheckIcon
                  : isNonUi
                    ? LayersIcon
                    : ClockIcon;
            return (
              <div
                key={row.kind}
                className="grid gap-2 py-3.5 sm:grid-cols-[160px_1fr_auto] sm:items-center sm:gap-4"
              >
                <div className="flex items-center gap-2.5 font-medium text-foreground">
                  <Icon className="size-3.5 shrink-0 text-muted-foreground" />
                  <span>{row.label}</span>
                </div>
                <div className="min-w-0">
                  <div className="flex flex-wrap items-baseline gap-2">
                    <span
                      className={cn(
                        row.tone === "destructive" && "font-semibold text-destructive",
                        row.tone === "bold" && "font-semibold text-foreground",
                        row.tone === "muted" && "text-muted-foreground",
                        row.tone === "default" && "font-medium text-foreground",
                      )}
                    >
                      {row.status}
                    </span>
                    {row.detail ? (
                      <span className="text-meta text-muted-foreground">{row.detail}</span>
                    ) : null}
                  </div>
                  {row.sub ? (
                    <div className="mt-0.5 text-meta text-muted-foreground">{row.sub}</div>
                  ) : null}
                </div>
                <div className="flex flex-wrap items-center gap-3.5 text-row sm:justify-end">
                  {row.kind === "tests" && row.sessionId ? (
                    <button
                      type="button"
                      className="font-medium text-info hover:underline"
                      onClick={() =>
                        setReviewSheet({
                          title: row.status === "Failed" ? "Test failure" : "Test log",
                          ...(row.sessionId ? { sessionId: row.sessionId } : {}),
                        })
                      }
                    >
                      {row.status === "Failed" ? "View failure" : "View log"}
                    </button>
                  ) : null}
                  {row.kind === "review" && (row.sessionId || lastCheck?.review) ? (
                    <button
                      type="button"
                      className="font-medium text-info hover:underline"
                      onClick={() =>
                        setReviewSheet({
                          title: "Independent review",
                          ...(row.sessionId ? { sessionId: row.sessionId } : {}),
                        })
                      }
                    >
                      Read review
                    </button>
                  ) : null}
                  {row.kind === "live" && (evidence.latest || lastCheck) ? (
                    <button
                      type="button"
                      className="inline-flex items-center gap-1.5 font-medium text-info hover:underline"
                      onClick={() => setWalkthroughOpen(true)}
                    >
                      {capture?._tag === "Video" ? (
                        <>
                          <PlayIcon className="size-3 fill-current" />
                          <span>
                            Watch{" "}
                            {durationLabel ? (
                              <span className="font-mono">{durationLabel}</span>
                            ) : (
                              "walkthrough"
                            )}
                          </span>
                        </>
                      ) : isNonUi ? (
                        <span>View receipt</span>
                      ) : (
                        <span>Inspect check</span>
                      )}
                    </button>
                  ) : null}
                  {row.kind === "live" &&
                  !evidence.latest &&
                  !lastCheck &&
                  onCheck &&
                  targetName ? (
                    <button
                      type="button"
                      className="font-medium text-info hover:underline"
                      onClick={() => onCheck()}
                    >
                      Run live check
                    </button>
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>

        {/* Quiet Tier 3 Machinery row */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b py-3.5 text-meta text-muted-foreground">
          <span>
            {linked.length} {linked.length === 1 ? "session" : "sessions"}
            {runningSessions.length > 0
              ? ` (${runningSessions.length} running${runningAgent ? ` · ${runningAgent}` : ""})`
              : ""}
            {changeId && !stats.isPending && !stats.isError && stats.data.files > 0 ? (
              <>
                {" · "}
                <span className="font-mono text-added">+{stats.data.additions}</span>{" "}
                <span className="font-mono text-removed">-{stats.data.deletions}</span> across{" "}
                {stats.data.files} {stats.data.files === 1 ? "file" : "files"}
              </>
            ) : null}
          </span>
          <button
            type="button"
            className="inline-flex items-center gap-1 font-medium text-info hover:underline"
            onClick={() => onGo({ feature: feature?.id, change: c.id, view: "sessions" })}
          >
            Inspect sessions and diff
            <ArrowRightIcon className="size-3.5" />
          </button>
        </div>
      </section>

      {/* THE ONE RAISED ELEMENT: Bottom Floating Question / Steer Card */}
      <div className="mt-auto pt-8">
        <div className="overflow-hidden rounded-xl border bg-card shadow-card">
          {waiting ? (
            <div className="grid gap-3 p-4">
              <div className="flex flex-wrap items-center justify-between gap-2 text-meta">
                <span className="text-muted-foreground">
                  {waiting.agent}
                  {waiting.model ? ` (${waiting.model})` : ""} · Waiting on you
                </span>
                <div className="flex flex-wrap items-center gap-3.5">
                  <button
                    type="button"
                    className="font-medium text-info hover:underline"
                    onClick={() => setEvidenceSheetOpen(true)}
                  >
                    What {waiting.agent} checked
                  </button>
                  <Link
                    {...sessionLink(waiting.id)}
                    search={sessionSearch}
                    className="inline-flex items-center gap-1 font-medium text-info hover:underline"
                  >
                    Open session
                    <ArrowRightIcon className="size-3.5" />
                  </Link>
                </div>
              </div>
              <Answer
                key={waiting.id}
                row={waiting}
                canAnswer={viewerId === waiting.ownerUserId && !c.run?.cancel}
              />
              {editable && !c.run && nextSlot && waiting.status.lump === "idle" ? (
                <div className="flex justify-end border-t pt-3">
                  <Button disabled={busy} onClick={onAccept}>
                    Accept result
                  </Button>
                </div>
              ) : null}
            </div>
          ) : (
            <form
              onSubmit={(event) => {
                event.preventDefault();
                submitComposer();
              }}
            >
              <div className="px-4 pt-3.5 pb-2">
                <textarea
                  rows={2}
                  aria-label="Message this change's session"
                  placeholder={
                    steerTarget
                      ? "Ask about this change or tell an agent what to fix…"
                      : "Start a session on this change to message an agent…"
                  }
                  disabled={!steerTarget || sendMessage.isPending}
                  value={draft}
                  onChange={(event) => {
                    setDraft(event.target.value);
                    if (sendError) setSendError("");
                    if (sentNote) setSentNote("");
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && !event.shiftKey) {
                      event.preventDefault();
                      submitComposer();
                    }
                  }}
                  className="w-full resize-none bg-transparent text-prose text-foreground placeholder:text-faint focus:outline-none disabled:cursor-not-allowed disabled:opacity-60"
                />
                {sendError ? (
                  <p role="alert" className="mt-1 text-meta text-destructive">
                    {sendError}
                  </p>
                ) : sentNote ? (
                  <p role="status" className="mt-1 text-meta text-muted-foreground">
                    {sentNote}
                  </p>
                ) : null}
              </div>
              <div className="flex items-center justify-between gap-3 px-4 pt-1 pb-3">
                <span className="min-w-0 truncate text-2xs text-muted-foreground">
                  {contextParts.length > 0 ? (
                    <>
                      Context loaded: <span className="font-mono">{contextParts.join(", ")}</span>
                    </>
                  ) : steerTarget ? (
                    <>Target session: {steerTarget.title}</>
                  ) : (
                    <>No session started yet</>
                  )}
                </span>
                <Button
                  type="submit"
                  size="icon-sm"
                  disabled={!steerTarget || !draft.trim() || sendMessage.isPending}
                  aria-label="Send message"
                >
                  <ArrowUpIcon className="size-4" />
                </Button>
              </div>
            </form>
          )}
        </div>
      </div>

      {/* Tier 2 On-Demand Side Sheets */}
      <WalkthroughSideSheet
        open={walkthroughOpen}
        onOpenChange={setWalkthroughOpen}
        title={isNonUi ? "Runtime check" : "Live check"}
        targetName={targetName}
        subject={c}
        contextIssue={contextIssue}
        bugs={knownBugs.filter((b) => isOpen(b) && !!b.target && !!b.reproduction)}
        sessions={rows}
        rows={linked}
        detail={detail}
        review={onReview}
        check={onCheck}
        seekRequest={walkthroughSeek}
      />

      {waiting ? (
        <AgentEvidenceSideSheet
          open={evidenceSheetOpen}
          onOpenChange={setEvidenceSheetOpen}
          session={waiting}
          changeId={changeId}
          agentLabel={waiting.agent}
          sessionSearch={sessionSearch}
        />
      ) : null}

      {reviewSheet ? (
        <ReviewNotesSideSheet
          open
          onOpenChange={(open) => {
            if (!open) setReviewSheet(null);
          }}
          title={reviewSheet.title}
          session={rows.find((r) => r.id === reviewSheet.sessionId)}
          verdict={lastCheck?.review?.verdict ?? null}
          verdictBy={lastCheck?.review?.by ?? null}
          verdictAt={lastCheck?.review?.at ?? null}
          verdictNote={lastCheck?.review?.note ?? null}
          sessionSearch={sessionSearch}
        />
      ) : null}
    </div>
  );
}

/** State-driven primary header button for a Change Check-in sheet (one cobalt CTA per view). */
export function ChangePrimaryAction({
  progress,
  detail,
  editable,
  busy,
  hasStaleCheck,
  onLaunch,
  onCheck,
}: {
  progress: Progress;
  detail: ProjectDetailDto;
  editable: boolean;
  busy: boolean;
  hasStaleCheck: boolean;
  onLaunch: () => void;
  onCheck: RunCheck | undefined;
}) {
  const c = progress.change;
  const pulls = changePullRequests(detail, c.worktree);
  const nextSlot = c.steps[progress.index]?.sessions[progress.slot];

  if (progress.state === "Waiting on you") return null;

  if (
    editable &&
    !c.run &&
    nextSlot &&
    ["Planned", "Ready to continue", "Failed", "Stopped"].includes(progress.state)
  ) {
    const label =
      progress.state === "Failed"
        ? "Retry"
        : progress.state === "Stopped"
          ? "Resume"
          : progress.state === "Planned"
            ? c.steps.length > 1
              ? "Start workflow"
              : "Start session"
            : `Start ${nextSlot.name}`;
    return (
      <Button disabled={busy} onClick={onLaunch}>
        {label}
      </Button>
    );
  }

  if (hasStaleCheck && onCheck) {
    return (
      <Button disabled={busy} onClick={() => onCheck()}>
        Re-run live check
      </Button>
    );
  }

  const open = pulls.filter((pr) => pr.state === "open");
  if (open.length > 0 && progress.state === "Completed") {
    return (
      <div className="flex flex-wrap gap-2">
        {open.map((pr) => (
          <a
            key={pr.url}
            href={pr.url}
            target="_blank"
            rel="noreferrer"
            className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-primary px-3 text-control font-medium text-primary-foreground hover:opacity-95"
          >
            Open {pullRequestName(pr)}
            <ArrowUpRightIcon className="size-3.5" />
          </a>
        ))}
      </div>
    );
  }

  if (onCheck) {
    return (
      <Button disabled={busy} onClick={() => onCheck()}>
        Run live check
      </Button>
    );
  }

  return null;
}
