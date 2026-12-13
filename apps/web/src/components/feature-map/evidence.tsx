import type { MapChange, MapFeature, MapBug } from "@mend/domain/workbench";
import { Lump } from "@mend/ui/components/lump";
import { Button, buttonVariants } from "@mend/ui/components/ui/button";
import { useQuery, useMutation } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { ArrowUpRightIcon, ChevronRightIcon, MonitorIcon } from "lucide-react";
import { useState } from "react";

import { ProofArtifactDialog } from "#/components/change/change-proof-artifacts";
import { ChangeSize } from "#/components/project/sessions-tab";
import type { ProjectDetailDto } from "#/lib/api";
import type { ProjectSessionRow } from "#/lib/project-sessions";
import { sessionLink } from "#/lib/session-sheet";
import { useTRPC } from "#/lib/trpc";

import { CheckReview, type Decision } from "./check-review.tsx";
import { date } from "./model.ts";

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
  subject: MapChange | MapFeature | undefined;
  targetName: string | undefined;
  bugs: readonly MapBug[];
  review: (d: Decision) => void;
}
export function Evidence({
  subject,
  targetName,
  bugs,
  review,
  sessions,
  rows,
  detail,
  check,
}: {
  sessions: readonly ProjectSessionRow[];
  rows: readonly ProjectSessionRow[];
  detail: ProjectDetailDto;
  check: (() => void) | undefined;
} & ReviewProps) {
  const last = subject?.checks?.at(-1);
  const checkSession = sessions.find((r) => r.id === last?.session);
  const targets = rows.filter((r, i) => rows.findIndex((o) => o.worktreeId === r.worktreeId) === i);
  const target = checkSession ?? (subject && "worktree" in subject ? targets[0] : undefined);
  const pulls = detail.worktreeAnnotations.flatMap((a) =>
    a.pullRequest && targets.some((t) => t.worktreeId === a.worktreeId) ? [a.pullRequest] : [],
  );
  return (
    <div className="grid min-w-0 gap-6 border-t py-5 lg:grid-cols-2 lg:gap-9">
      <section className="min-w-0">
        <h3 className="mb-2 font-semibold">Sessions</h3>
        {rows.length === 0 ? (
          <p className="text-muted-foreground">No sessions linked yet.</p>
        ) : (
          rows.map((r) => {
            const pr = detail.worktreeAnnotations.find(
              (a) => a.worktreeId === r.worktreeId,
            )?.pullRequest;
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
                {pr && (
                  <a
                    href={pr.url}
                    target="_blank"
                    rel="noreferrer"
                    className="text-meta text-primary"
                  >
                    #{pr.number}
                  </a>
                )}
              </div>
            );
          })
        )}
        {pulls.length > 0 && (
          <>
            <h3 className="mt-4 mb-2 font-semibold">Pull requests</h3>
            {pulls.map((p) => (
              <a
                target="_blank"
                rel="noreferrer"
                className="flex items-center gap-2 border-t py-3 hover:text-primary"
                key={p.url}
                href={p.url}
              >
                {detail.project.name} #{p.number}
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
              className="flex items-center justify-between border-t py-3 text-primary"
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
      <section className="min-w-0">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <h3 className="font-semibold">Last live check</h3>
          <span className="truncate text-meta text-muted-foreground">
            {targetName ?? "No target"}
          </span>
        </div>
        {target ? (
          <Observations
            key={last?.key ?? target.worktreeId}
            subject={subject}
            targetName={targetName}
            bugs={bugs}
            review={review}
            row={target}
            check={check}
            request={last}
            session={checkSession}
          />
        ) : (
          <p className="border-t py-3 text-muted-foreground">
            {last
              ? last.session
                ? "Check session unavailable."
                : "Start unconfirmed."
              : "No live check."}{" "}
            {targetName && check && (
              <Button variant="outline" onClick={check}>
                {last ? "Retry live check" : "Run live check"}
              </Button>
            )}
          </p>
        )}
      </section>
    </div>
  );
}

function Observations({
  subject,
  targetName,
  bugs,
  review,
  request,
  session,
  row,
  check,
}: {
  request: NonNullable<MapChange["checks"]>[number] | undefined;
  session: ProjectSessionRow | undefined;
  row: ProjectSessionRow;
  check: (() => void) | undefined;
} & ReviewProps) {
  const trpc = useTRPC();
  const [open, setOpen] = useState("");
  const tree = useQuery(
    trpc.worktrees.detail.queryOptions({ id: row.worktreeId }, { refetchInterval: 30000 }),
  );
  const previews = useQuery(
    trpc.worktrees.previews.queryOptions({ id: row.worktreeId }, { refetchInterval: 15000 }),
  );
  const proofs = useQuery(
    trpc.changes.proofArtifacts.queryOptions(
      { changeId: row.changeId ?? "" },
      { enabled: !!row.changeId, refetchInterval: 15000 },
    ),
  );
  const items =
    proofs.isPending || proofs.isError
      ? []
      : proofs.data.toSorted(
          (a, b) => b.artifact.observedFrom.getTime() - a.artifact.observedFrom.getTime(),
        );
  const running = session && ["run", "wait"].includes(session.status.lump);
  const latest = request
      ? items.find((item) => request.session && item.artifact.sessionId === request.session)
      : items[0],
    source = latest?.artifact.source;
  const selected = items.find((v) => v.artifact.id === open);
  const checkpoint = tree.isPending || tree.isError ? undefined : tree.data.checkpoints.at(-1);
  const service = useMutation(
    trpc.previews.startServerPreview.mutationOptions({
      onSuccess: () => void previews.refetch(),
      onError: () => void previews.refetch(),
    }),
  );
  const links =
    previews.isPending || previews.isError
      ? []
      : previews.data.previews.flatMap((p) =>
          p.open ? [{ href: p.open, name: p.preview.serviceName }] : [],
        );
  const expiry = subject && "goal" in subject ? subject.expiryHours : 0;
  const staleReason =
    request?.target && request.target !== targetName
      ? "The target changed."
      : expiry && request && Date.now() - request.at >= expiry * 3600000
        ? "The review period expired."
        : !checkpoint || checkpoint.unconfirmed
          ? "The current checkpoint cannot be confirmed."
          : source?._tag !== "Checkpoint"
            ? "The tested revision is unknown."
            : source.checkpointId !== checkpoint.id
              ? "The worktree has a newer checkpoint."
              : null;
  const stale = !!staleReason;
  const capture = latest?.artifact.capture;
  return (
    <div className="grid gap-3 border-t py-3">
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
            !!latest.mediaPath &&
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
                      ? request?.review
                        ? ". Latest checkpoint."
                        : ". Latest checkpoint. Live state unverified."
                      : ". Current checkpoint unavailable.")
                : "Current revision unknown."}
          </p>
        </>
      ) : (
        <p className="text-muted-foreground">
          {request ? "No capture for this attempt." : "No live check"}
        </p>
      )}
      <div className="relative grid min-h-36 place-items-center overflow-hidden rounded-lg border bg-muted/40">
        {latest?.mediaPath ? (
          <button
            type="button"
            className="w-full"
            aria-label="Open capture"
            onClick={() => setOpen(latest.artifact.id)}
          >
            {capture?._tag === "Video" ? (
              <video muted src={latest.mediaPath} className="max-h-60 w-full" />
            ) : (
              <img
                className="max-h-60 w-full object-contain"
                src={latest.mediaPath}
                alt={latest.artifact.title}
              />
            )}
          </button>
        ) : (
          <MonitorIcon className="size-6 text-muted-foreground" />
        )}
        <div className="absolute right-2 bottom-2 flex flex-wrap gap-1">
          {previews.isPending ? (
            "Checking preview…"
          ) : previews.isError ? (
            <Button variant="outline" onClick={() => void previews.refetch()}>
              Retry preview
            </Button>
          ) : links.length ? (
            links.map((l) => (
              <a
                className={buttonVariants({ variant: "outline" })}
                href={l.href}
                key={l.href}
                target="_blank"
                rel="noreferrer"
              >
                Open live preview{links.length > 1 && " · " + l.name}
                <ArrowUpRightIcon />
              </a>
            ))
          ) : (
            <>
              {check &&
                previews.data.previews.some(
                  (p) => p.binding._tag === "Unbound" && p.binding.reason === "no-live-attempt",
                ) && (
                  <Button
                    disabled={service.isPending}
                    onClick={() =>
                      service.mutate({
                        worktreeId: row.worktreeId,
                        serviceName: previews.data.previews[0]?.preview.serviceName ?? null,
                      })
                    }
                  >
                    {service.isPending ? "Starting…" : "Start service"}
                  </Button>
                )}
              <Link
                className={buttonVariants({ variant: "outline" })}
                to="/sessions/$sessionId/$view"
                params={{ sessionId: row.id, view: "preview" }}
                target="_blank"
              >
                Configure preview
                <ArrowUpRightIcon />
              </Link>
            </>
          )}
        </div>
      </div>
      {service.isError && (
        <p role="alert">Couldn’t start the preview. Check its configuration and retry.</p>
      )}
      <div className="flex flex-wrap gap-2">
        {latest && (
          <Button variant="outline" onClick={() => setOpen(latest.artifact.id)}>
            Check report
          </Button>
        )}
        {check && (
          <Button className="ml-auto" variant="outline" disabled={!!running} onClick={check}>
            {running
              ? "Check in progress"
              : request && !latest
                ? "Retry live check"
                : "Run live check"}
          </Button>
        )}
      </div>
      {items.map((item) => (
        <button
          type="button"
          className="flex items-center justify-between gap-2 border-t py-2 text-left"
          key={item.artifact.id}
          onClick={() => setOpen(item.artifact.id)}
        >
          {item.artifact.title}
          <span className="shrink-0 text-primary">View artifact</span>
        </button>
      ))}
      {selected && <ProofArtifactDialog view={selected} onClose={() => setOpen("")} />}
    </div>
  );
}
