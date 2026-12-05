import { PreviewId, type ServiceId, type WorktreeId } from "@mend/domain";
import {
  Preview,
  PREVIEW_CONTROL_INITIAL,
  PreviewControl,
  type PreviewControlRead,
  previewGatewayResolution,
  type PreviewAttemptEvidence,
  previewResumeCandidate,
  type PreviewTarget,
  PreviewView,
  resolvePreviewBinding,
  selectPreviewTarget,
  type Service,
} from "@mend/domain/workbench";
import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { Effect, Schema } from "effect";

import { type MendDatabase } from "../../client.ts";
import {
  agentSessions,
  previewControls,
  previewPreparations,
  previews,
  services,
  sessionProcesses,
  worktrees,
} from "../../schema/workbench.ts";
import { type PreviewGatewaySnapshot, PreviewReadError } from "../previews.ts";
import { toService } from "../services.ts";
import { toSessionProcess } from "../session-processes.ts";
import { WorktreeNotFoundError } from "../worktrees.ts";

export type Reader = Pick<MendDatabase, "select">;

export const decodePreview = (row: typeof previews.$inferSelect) =>
  Schema.decodeUnknownEffect(Preview)({
    ...row,
    state:
      row.projectId === null
        ? "removed"
        : row.worktreeId !== null
          ? "kept"
          : row.scope === "project"
            ? "unassigned"
            : "removed",
  }).pipe(Effect.orDie);

export const targetsIn = (tx: Reader, worktreeIds: ReadonlyArray<WorktreeId>) =>
  tx
    .select({
      worktreeId: agentSessions.worktreeId,
      workspaceId: agentSessions.sealantWorkspaceId,
      service: services,
      liveAttempt: sessionProcesses,
      recordedCommand: sql<boolean>`EXISTS (
        SELECT 1 FROM session_processes recorded
        WHERE recorded.service_id = ${services.id}
          AND recorded.session_id = ${services.sessionId}
          AND recorded.kind = 'service'
          AND jsonb_array_length(recorded.argv) > 0
      )`,
    })
    .from(services)
    .innerJoin(agentSessions, eq(agentSessions.id, services.sessionId))
    .leftJoin(
      sessionProcesses,
      and(
        eq(sessionProcesses.serviceId, services.id),
        eq(sessionProcesses.sessionId, services.sessionId),
        eq(sessionProcesses.kind, "service"),
        isNull(sessionProcesses.exitedAt),
      ),
    )
    .where(inArray(agentSessions.worktreeId, [...worktreeIds]))
    .pipe(
      Effect.map((rows) => {
        const byWorktree = new Map<WorktreeId, Array<PreviewTarget>>();
        for (const row of rows) {
          const targets = byWorktree.get(row.worktreeId) ?? [];
          targets.push({
            service: toService(row.service),
            liveAttempt: row.liveAttempt === null ? null : toSessionProcess(row.liveAttempt),
            recordedCommand: row.recordedCommand,
            workspaceId: row.workspaceId,
          });
          byWorktree.set(row.worktreeId, targets);
        }
        return byWorktree;
      }),
    );

export const targetsOf = (tx: Reader, worktreeId: WorktreeId) =>
  Effect.map(targetsIn(tx, [worktreeId]), (byWorktree) => byWorktree.get(worktreeId) ?? []);

export const readPreviews = (tx: Reader, id: WorktreeId) =>
  Effect.gen(function* () {
    const [worktree] = yield* tx
      .select({ id: worktrees.id })
      .from(worktrees)
      .where(eq(worktrees.id, id));
    if (worktree === undefined) return yield* new WorktreeNotFoundError({ id });
    const rows = yield* tx
      .select()
      .from(previews)
      .where(eq(previews.worktreeId, id))
      .orderBy(asc(previews.serviceName));
    const targets = yield* targetsOf(tx, id);
    const views = yield* Effect.forEach(rows, (row) =>
      Effect.map(decodePreview(row), (preview) =>
        PreviewView.make({ preview, binding: resolvePreviewBinding(preview, targets) }),
      ),
    );
    const named = new Set(rows.map((row) => row.serviceName));
    const unnamed = [
      ...new Set(
        targets.flatMap(({ service }) =>
          service.browserScheme === null || named.has(service.name) ? [] : [service.name],
        ),
      ),
    ].toSorted();
    return { views, unnamed };
  });

export const controlOfRow = (row: typeof previewControls.$inferSelect | undefined) =>
  row === undefined
    ? Effect.succeed(PREVIEW_CONTROL_INITIAL)
    : Schema.decodeUnknownEffect(PreviewControl)(
        row.state === "stopped"
          ? {
              _tag: "Stopped",
              revision: row.revision,
              by: row.stoppedBy,
              at: row.stoppedAt,
              seq: row.stoppedSeq,
            }
          : { _tag: "Automatic", revision: row.revision },
      ).pipe(Effect.orDie);

export const readControl = (tx: Reader, id: PreviewId) =>
  tx
    .select()
    .from(previewControls)
    .where(eq(previewControls.previewId, id))
    .pipe(Effect.flatMap(([row]) => controlOfRow(row)));

export const historiesOf = (tx: Reader, candidates: ReadonlyArray<Service>) =>
  candidates.length === 0
    ? Effect.succeed(new Map<ServiceId, Array<PreviewAttemptEvidence>>())
    : tx
        .select()
        .from(sessionProcesses)
        .where(
          and(
            inArray(
              sessionProcesses.serviceId,
              candidates.map((service) => service.id),
            ),
            eq(sessionProcesses.kind, "service"),
          ),
        )
        .orderBy(desc(sessionProcesses.createdAt), desc(sessionProcesses.id))
        .pipe(
          Effect.map((rows) => {
            const sessionOf = new Map(candidates.map((service) => [service.id, service.sessionId]));
            const histories = new Map<ServiceId, Array<PreviewAttemptEvidence>>();
            for (const row of rows) {
              if (row.serviceId === null || sessionOf.get(row.serviceId) !== row.sessionId)
                continue;
              const history = histories.get(row.serviceId) ?? [];
              history.push({ attempt: toSessionProcess(row), reachable: row.reachedAt !== null });
              histories.set(row.serviceId, history);
            }
            return histories;
          }),
        );

export const readGatewaySnapshots = (tx: Reader, ids: ReadonlyArray<PreviewId>) =>
  Effect.gen(function* () {
    const read = new Map<PreviewId, PreviewGatewaySnapshot>();
    if (ids.length === 0) return read;
    const rows = yield* tx
      .select({
        preview: previews,
        control: previewControls,
        byName: sql<string | null>`(select nullif(u.name, '') from "user" u
          where u.id = ${previewControls.stoppedBy})`,
      })
      .from(previews)
      .leftJoin(previewControls, eq(previewControls.previewId, previews.id))
      .where(inArray(previews.id, [...new Set(ids)]));
    const found = yield* Effect.forEach(rows, (row) =>
      Effect.gen(function* () {
        const control = yield* controlOfRow(row.control ?? undefined);
        const named: PreviewControlRead =
          control._tag === "Stopped" ? { ...control, byName: row.byName ?? "a member" } : control;
        return { preview: yield* decodePreview(row.preview), control: named };
      }),
    );
    const worktreeIds = [
      ...new Set(
        found.flatMap(({ preview }) => (preview.worktreeId === null ? [] : [preview.worktreeId])),
      ),
    ];
    const targets = worktreeIds.length === 0 ? new Map() : yield* targetsIn(tx, worktreeIds);
    const selected = found.map(({ preview, control }) => {
      const selection = selectPreviewTarget(
        preview,
        preview.worktreeId === null ? [] : (targets.get(preview.worktreeId) ?? []),
      );
      return { preview, control, selection, candidate: previewResumeCandidate(selection) };
    });
    const histories = yield* historiesOf(
      tx,
      selected.flatMap(({ candidate }) => (candidate === null ? [] : [candidate])),
    );
    const preparing = new Set(
      (yield* tx
        .select({ previewId: previewPreparations.previewId })
        .from(previewPreparations)
        .where(
          and(
            inArray(previewPreparations.previewId, [...new Set(ids)]),
            eq(previewPreparations.state, "starting"),
            isNull(previewPreparations.decidedAt),
            sql`${previewPreparations.leaseUntil} > now()`,
          ),
        )).map((row) => row.previewId),
    );
    for (const { preview, control, selection, candidate } of selected) {
      const history = candidate === null ? [] : (histories.get(candidate.id) ?? []);
      read.set(preview.id, {
        preview,
        resolution:
          preparing.has(preview.id) && preview.state === "kept"
            ? control._tag === "Stopped"
              ? { _tag: "Stopped", control }
              : { _tag: "Starting", revision: control.revision, attemptId: null, workspaceId: null }
            : previewGatewayResolution(control, selection, history),
      });
    }
    return read;
  });

export const takeSeq = (tx: Reader) =>
  tx
    .select({ seq: sql<number>`nextval('preview_control_seq')::integer` })
    .from(sql`(select 1) as one`)
    .pipe(
      Effect.flatMap(([row]) =>
        row === undefined
          ? Effect.die(new Error("nextval answered no row"))
          : Effect.succeed(row.seq),
      ),
    );

export const queryErrorsFail = {
  EffectDrizzleQueryError: (cause: unknown) => Effect.fail(new PreviewReadError({ cause })),
  SqlError: (cause: unknown) => Effect.fail(new PreviewReadError({ cause })),
};

export const queryErrorsDie = {
  EffectDrizzleQueryError: (error: unknown) => Effect.die(error),
  SqlError: (error: unknown) => Effect.die(error),
};
