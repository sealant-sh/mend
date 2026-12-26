import type { WorktreeRangeDiff } from "@mend/api-contracts";
import {
  checkTargetChanged,
  checkRevisionIssue,
  closingCheckRange,
  type CheckSnapshot,
  isOpen,
  type RecordFact,
} from "@mend/domain/feature-map-model";
import {
  checkContextIssue,
  type MapFeature,
  type FeatureMap,
  type MapChange,
  type FeatureMapSnapshot,
  type MapReview,
} from "@mend/domain/workbench";
import { skipToken, useQuery } from "@tanstack/react-query";

import {
  firstReadyAgent,
  type Activity,
  type ChangeProgress,
  type MapActions,
} from "@/data/feature-map";
import type { ProjectDetailDto } from "@/data/live";
import { usePairing } from "@/data/pairing-scope";
import { uuidV4 } from "@/data/random";
import { useChangeProofArtifacts } from "@/data/review";

type Subject = MapChange | MapFeature;
type Check = NonNullable<MapChange["checks"]>[number];
type Checkpoint = CheckSnapshot & { readonly ordinal: number };

function checksFor(
  map: FeatureMap,
  id: string,
  change: (list: readonly Check[]) => readonly Check[],
): FeatureMap {
  const update = <T extends Subject>(s: T) =>
    s.id === id ? { ...s, checks: change(s.checks ?? []) } : s;
  return { ...map, features: map.features.map(update), changes: map.changes.map(update) };
}

export function recordReview(
  map: FeatureMap,
  id: string,
  key: string,
  review: MapReview,
  current: ChangeProgress | undefined,
) {
  const next = checksFor(map, id, (list) =>
    list.map((c) => (c.key === key ? { ...c, review } : c)),
  );
  if (review.verdict !== "Passed") return next;
  return {
    ...next,
    changes: next.changes.map((c) =>
      c.id === id && current?.state === "Needs check" && c.checks?.at(-1)?.step === current.index
        ? {
            ...c,
            launchError: null,
            attempts: c.attempts.map((a) =>
              a.step === current.index ? { ...a, verified: true } : a,
            ),
          }
        : c,
    ),
    bugs: next.bugs.map((b) =>
      b.autoClose && isOpen(b) && review.bugs.includes(b.id)
        ? {
            ...b,
            history: [
              ...b.history,
              {
                state: "Fixed" as const,
                at: review.at,
                by: review.by,
                note: review.note,
                duplicate: null,
              },
            ],
          }
        : b,
    ),
  };
}

export function useCheck(
  subject: Subject | undefined,
  snapshot: FeatureMapSnapshot,
  detail: ProjectDetailDto,
  activity: Activity,
) {
  const { machine } = usePairing();
  const request = subject?.checks?.at(-1);
  const change = subject && "goal" in subject ? subject : undefined;
  const row = activity.rows.find((r) => r.id === request?.session);
  const target =
    subject && "release" in subject
      ? subject.release.trim() || detail.project.defaultBranch
      : detail.worktrees?.find((t) => t.id === change?.worktree)?.name;
  const tree = useQuery({
    queryKey: ["worktree", row?.worktreeId, "checkpoints"],
    enabled: !!row?.worktreeId,
    queryFn: () =>
      machine.read<{ checkpoints: readonly Checkpoint[] }>("/worktrees/" + row?.worktreeId),
    refetchInterval: 15000,
  });
  const proofs = useChangeProofArtifacts(row?.changeId ?? "");
  const checkpoint = tree.isSuccess ? tree.data.checkpoints.at(-1) : undefined;
  const latest = proofs.isSuccess
    ? proofs.data
        .filter((v) => v.artifact.sessionId === request?.session)
        .toSorted((a, b) =>
          (b.artifact.observedFrom ?? "").localeCompare(a.artifact.observedFrom ?? ""),
        )[0]
    : undefined;
  const source = latest?.artifact.source;
  const compare = closingCheckRange(
    request?.session,
    source?._tag === "Checkpoint" ? source.checkpointId : undefined,
    tree.data?.checkpoints.at(-2),
    checkpoint,
  );
  const files = useQuery({
    queryKey: ["worktree", compare?.id, "diff", compare?.from, compare?.to],
    queryFn: compare
      ? async () => {
          const slice = await machine.read<Pick<WorktreeRangeDiff, "files" | "listingCut">>(
            "/worktrees/" + compare.id + "/diff?from=" + compare.from + "&to=" + compare.to,
          );
          return { count: slice.files.length, more: slice.listingCut };
        }
      : skipToken,
    staleTime: Infinity,
  });
  const issue = request ? checkContextIssue(request, snapshot.context, snapshot.map.bugs) : null;
  const staleReason =
    subject && checkTargetChanged(subject, target, row)
      ? "The target changed."
      : (issue ??
        (change?.expiryHours && request && Date.now() - request.at >= change.expiryHours * 3600000
          ? "The review period expired."
          : !checkpoint || checkpoint.unconfirmed
            ? "The current checkpoint cannot be confirmed."
            : source?._tag !== "Checkpoint"
              ? "The tested revision is unknown."
              : checkRevisionIssue(
                  source.checkpointId === checkpoint.id,
                  compare && files.isSuccess ? files.data : undefined,
                )));
  const pending =
    (!!row?.worktreeId && tree.isPending) ||
    (!!row?.changeId && proofs.isPending) ||
    (!!compare && files.isPending);
  const fact: RecordFact | undefined = request
    ? {
        label: "Last live check",
        target: change ? { kind: "change", id: change.id } : { kind: "check" },
        text: JSON.stringify({
          change: change?.title,
          at: request.at,
          target: request.target,
          status: row?.status.word ?? "Unavailable",
          capture: latest?.artifact.capture._tag ?? "No capture",
          observed: latest?.artifact.observedFrom,
          latestCheckpoint: checkpoint?.id,
          staleReason,
          verdict: request.review?.verdict ?? "Unreviewed",
          note: request.review?.note,
        }),
      }
    : undefined;
  const bugs = snapshot.map.bugs.filter(
    (b) =>
      isOpen(b) &&
      (change ? b.fixes.includes(change.id) : subject && b.features.includes(subject.id)),
  );
  const running = row && ["run", "wait"].includes(row.status.lump);
  const allowPass =
    !staleReason &&
    !!latest?.mediaPath &&
    !!row &&
    ["idle", "done"].includes(row.status.lump) &&
    ["Screenshot", "Video"].includes(latest.artifact.capture._tag);

  async function start(actions: MapActions, current: ChangeProgress | undefined, service?: string) {
    if (!subject || !target) return;
    const harness = firstReadyAgent(await actions.accounts());
    if (harness === null)
      throw new Error("Connect Codex, Claude Code or Antigravity before running a live check.");
    const resume =
      request &&
      !request.session &&
      request.target === target &&
      (await machine.read<{ state: string }>("/session-starts/" + request.key)).state !== "failed";
    const check: Check = resume
      ? request
      : {
          key: uuidV4(),
          session: null,
          target,
          at: Date.now(),
          reports: bugs.map((b) => b.id),
          ...(snapshot.context ? { context: snapshot.context } : {}),
          ...(service ? { service } : {}),
          ...(current?.state === "Needs check" ? { step: current.index } : {}),
        };
    if (!resume)
      await actions.save(
        snapshot,
        checksFor(snapshot.map, subject.id, (list) => [...list, check]),
      );
    const session = { harness, mode: "protocol", label: "Live check", autoLand: false };
    const result = await machine.write<{ id: string }>("POST", "/session-starts", {
      key: check.key,
      target: change?.worktree
        ? { _tag: "Worktree", worktreeId: change.worktree, session }
        : {
            _tag: "Project",
            projectId: detail.project.id,
            session: { ...session, name: null, base: target },
          },
      launch: {
        mode: "protocol",
        prompt: [
          "Run a live check for " +
            ("goal" in subject ? subject.title : subject.name) +
            " on " +
            target +
            ". Follow .mend/verify.md, exercise the app and record proof artifacts for the observed results. Report each missing scenario or failure. Do not edit the source or publish changes.",
          ...(check.service ? ["Check the " + check.service + " service."] : []),
          ...bugs.map((b) => [b.title, b.target, b.reproduction].join("\n")),
        ].join("\n\n"),
      },
    });
    const fresh = await actions.read();
    await actions.save(
      fresh,
      checksFor(fresh.map, subject.id, (list) =>
        list.map((c) => (c.key === check.key ? { ...c, session: result.id } : c)),
      ),
    );
  }
  return {
    request,
    target,
    row,
    latest,
    checkpoint,
    staleReason,
    pending,
    fact,
    running,
    allowPass,
    matchedClosingCheckpoint: !!compare && !staleReason,
    bugs,
    start,
  };
}
