import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import { StartSessionRequest } from "@mend/api-contracts";
import {
  CheckpointsRepo,
  ConversationTurnsRepo,
  ProjectsRepo,
  ProjectSettingsRepo,
  SessionListsRepo,
  WorktreesRepo,
} from "@mend/db";
import { type ProjectId, WorktreeId } from "@mend/domain";
import {
  canManageProject,
  checkContextIssue,
  instructions,
  isUnstartedPlan,
  OPEN_AGENT_TURN_STATUSES,
  type AgentTurn,
  type MapChange,
  type FeatureMap,
  type FeatureMapSnapshot,
  type Session,
} from "@mend/domain/workbench";
import { LaunchActions } from "@mend/sessions";
import { catchUnlessInterrupted } from "@mend/telemetry";
import { Effect, Layer, Schedule, Result } from "effect";

import { SessionStarts } from "./session-starts.ts";

/** The browser may have been open while someone changed the project environment. */
export function reviewsAreCurrent(previous: FeatureMapSnapshot, next: FeatureMap) {
  const prior = new Map(
    [...previous.map.features, ...previous.map.changes].map((item) => [item.id, item.checks]),
  );
  return [...next.features, ...next.changes].every(
    (item) =>
      item.checks?.every((check) => {
        if (check.review?.verdict !== "Passed") return true;
        const saved = prior.get(item.id)?.find((c) => c.key === check.key);
        if (saved?.review) return isDeepStrictEqual(saved, check);
        return (
          saved &&
          isDeepStrictEqual({ ...saved, review: check.review }, check) &&
          !checkContextIssue(check, previous.context, next.bugs)
        );
      }) ?? true,
  );
}

/** Only the server may advance an existing run. A second manager may still edit unrelated records. */
export function authorizedRuns(previous: FeatureMap, next: FeatureMap, user: string) {
  for (const change of next.changes) {
    const run = change.run;
    if (!run) continue;
    const saved = previous.changes.find((c) => c.id === change.id);
    if (saved?.run?.id === run.id) {
      if (
        !isDeepStrictEqual({ ...saved, features: change.features }, change) &&
        !(
          run.owner === user &&
          run.cancel &&
          isDeepStrictEqual({ ...saved, run: { ...saved.run, cancel: true } }, change)
        )
      )
        return false;
    } else if (run.owner !== user || run.cancel || change.attempts.some((a) => !a.session))
      return false;
  }
  return previous.changes.every((c) => {
    const updated = next.changes.find((n) => n.id === c.id);
    if (!updated) return isUnstartedPlan(c);
    if (!isUnstartedPlan(c) && isUnstartedPlan(updated)) return false;
    return !c.run || updated.run?.id === c.run.id;
  });
}

type Run = NonNullable<MapChange["run"]>;
type State = Pick<Session, "status" | "id" | "ownerUserId">;
// A protocol session stays running between turns. Only its last live reply can release
// the next step. A queued follow-up or a pending question still holds the worktree.
type Turn = Pick<AgentTurn, "status" | "imported" | "withdrawnHistoryRevision">;
export function workflowStatus(status: State["status"], turns: readonly Turn[]): State["status"] {
  if (status !== "running" && status !== "idle" && status !== "completed") return status;
  const live = turns.filter((t) => !t.imported && t.withdrawnHistoryRevision === null);
  if (live.some((t) => OPEN_AGENT_TURN_STATUSES.has(t.status))) return "running";
  const last = live.at(-1);
  if (!last) return status;
  return last.status === "completed" ? "idle" : "failed";
}

export function holdsWorktree(row: State) {
  return ["starting", "running", "waiting", "stopping"].includes(row.status);
}

export function releaseQueue(run: Run) {
  return run.cancel
    ? { run: null, waitFor: null }
    : {
        run: { ...run, waitForIdle: false },
        waitFor: null,
        paused: false,
        launchError: null,
      };
}

export function nextAction(change: MapChange, run: Run, rows: readonly State[]) {
  const stage = change.steps[run.step];
  if (!stage) return { kind: "failed", error: "Step unavailable." } as const;
  const attempts = stage.sessions.map((_, slot) =>
    change.attempts.findLast((a) => a.step === run.step && a.slot === slot),
  );
  const pending = attempts.find((a) => a && !a.session);
  if (pending) return { kind: "launch", attempt: pending } as const;
  if (run.cancel) return { kind: "cancel" } as const;
  if (run.retry) return { kind: "reserve", slot: run.slot } as const;
  const states = attempts.map((a) => rows.find((s) => s.id === a?.session)?.status);
  if (states.some((s) => s === "failed" || s === "stopped")) return { kind: "finish" } as const;
  const remaining = attempts.findIndex((a) => !a);
  if (remaining >= 0) return { kind: "reserve", slot: remaining } as const;
  if (states.includes(undefined))
    return { kind: "failed", error: "A required session is no longer available." } as const;
  if (states.some((s) => s !== "idle" && s !== "completed")) return { kind: "wait" } as const;
  if (stage.gate !== "automatic") return { kind: "finish" } as const;
  return { kind: "advance" } as const;
}

export const FeatureWorkflows = Layer.effectDiscard(
  Effect.gen(function* () {
    const maps = yield* ProjectSettingsRepo;
    const projects = yield* ProjectsRepo;
    const sessions = yield* SessionListsRepo;
    const turns = yield* ConversationTurnsRepo;
    const withTurnStatus = Effect.fnUntraced(function* (row: State) {
      if (row.status !== "running" && row.status !== "idle" && row.status !== "completed")
        return row;
      const history = yield* turns.listTurns(row.id);
      return { ...row, status: workflowStatus(row.status, history) };
    });
    const checkpoints = yield* CheckpointsRepo;
    const trees = yield* WorktreesRepo;
    const starts = yield* SessionStarts;
    const actions = yield* LaunchActions;

    // Commit a unique start key before creating a session. On contention or a restart the same key
    // recovers the same session through SessionStarts, including the first session's new worktree.
    const tick = Effect.fn("FeatureWorkflows.tick")(function* (id: ProjectId, changeId: string) {
      const { map, revision, context } = yield* maps.featureMap(id);
      const change = map.changes.find((c) => c.id === changeId);
      if (!change?.run) return;
      const run = change.run;
      const save = (patch: Partial<MapChange>) =>
        maps
          .saveFeatureMap(id, {
            revision,
            map: {
              ...map,
              changes: map.changes.map((c) =>
                c.id === changeId ? { ...c, ...patch, updatedAt: Date.now() } : c,
              ),
            },
          })
          .pipe(Effect.asVoid);
      const fail = (launchError: string) =>
        save({
          run: null,
          waitFor: null,
          launchError,
          attempts: change.attempts.filter((a) => a.session),
        });
      const [member] = yield* projects.forMember(run.owner, id);
      if (!member || member.removed !== null || !canManageProject(member.project, member.viewer))
        return yield* fail("Project access changed. Review access before retrying.");
      const actor = { userId: run.owner, organizationId: member.project.organizationId };
      const tree = change.worktree
        ? yield* trees.byId(WorktreeId.make(change.worktree)).pipe(Effect.orElseSucceed(() => null))
        : null;
      if (change.worktree && tree?.projectId !== id)
        return yield* fail("This worktree is no longer available.");
      const rows = tree ? yield* sessions.listForWorktree(tree.id) : [];
      if (run.cancel && (change.waitFor || run.waitForIdle)) return yield* save(releaseQueue(run));
      if (change.waitFor) {
        const prior = map.changes.find((c) => c.id === change.waitFor);
        if (!prior) return yield* fail("The preceding change is unavailable.");
        if (prior.run) return;
        if (!prior.worktree)
          return yield* fail("The preceding change did not start. Retry in a separate worktree.");
        const previous = yield* trees
          .byId(WorktreeId.make(prior.worktree))
          .pipe(Effect.orElseSucceed(() => null));
        if (previous?.projectId !== id)
          return yield* fail("The preceding worktree is unavailable.");
        const other = yield* Effect.forEach(
          yield* sessions.listForWorktree(previous.id),
          withTurnStatus,
          { concurrency: 4 },
        );
        if (!other.length) return yield* fail("The preceding session is unavailable.");
        if (other.some(holdsWorktree)) return;
        return yield* save(releaseQueue(run));
      }
      const current = new Set(
        change.steps[run.step]?.sessions.map(
          (_, slot) =>
            change.attempts.findLast((a) => a.step === run.step && a.slot === slot)?.session,
        ),
      );
      // Check again when reserving, even when the browser last saw an idle tree.
      // Already reserved slots recover using their original idempotency key.
      if (
        tree &&
        !run.cancel &&
        !change.attempts.some((a) => !a.session) &&
        (run.waitForIdle || run.retry || !change.attempts.some((a) => a.step === run.step))
      ) {
        const occupants = yield* Effect.forEach(rows, withTurnStatus, { concurrency: 4 });
        if (occupants.some(holdsWorktree)) {
          if (!run.waitForIdle) yield* save({ run: { ...run, waitForIdle: true } });
          return;
        }
        if (run.waitForIdle) return yield* save(releaseQueue(run));
      }
      const required = yield* Effect.forEach(
        rows.filter((s) => current.has(s.id)),
        withTurnStatus,
        { concurrency: 4 },
      );
      const action = nextAction(change, run, required);
      switch (action.kind) {
        case "wait":
          return;
        case "failed":
          return yield* fail(action.error);
        case "finish":
          return yield* save({
            run: null,
            attempts: change.attempts.map((a) =>
              required.some((row) => row.id === a.session && row.status === "failed")
                ? { ...a, failed: true }
                : a,
            ),
          });
        case "cancel":
          for (const row of rows)
            if (
              row.ownerUserId === run.owner &&
              ["running", "starting", "waiting", "idle"].includes(row.status) &&
              change.attempts.some((a) => a.session === row.id)
            )
              yield* actions.stop(row.id).pipe(Effect.ignore);
          return yield* save({ run: null, waitFor: null, paused: true });
        case "reserve":
          if (
            tree &&
            run.step > 0 &&
            change.steps[run.step - 1]?.gate === "check" &&
            !change.attempts.some((a) => a.step === run.step)
          ) {
            const request = change.checks?.at(-1);
            const review = request?.review;
            const latest = yield* checkpoints.latestForWorktree(tree.id);
            if (
              !request ||
              !!checkContextIssue(request, context, map.bugs) ||
              !review ||
              review.verdict !== "Passed" ||
              review.step !== run.step - 1 ||
              !latest ||
              latest.unconfirmed ||
              latest.id !== review.checkpoint ||
              (change.expiryHours && Date.now() - request.at >= change.expiryHours * 3600000)
            )
              return yield* save({
                run: null,
                launchError: "The live check is stale. Run it again.",
                attempts: change.attempts.map((a) =>
                  a.step === run.step - 1 ? { ...a, verified: false } : a,
                ),
              });
          }
          return yield* save({
            run: { ...run, retry: false },
            attempts: [
              ...change.attempts,
              { step: run.step, slot: action.slot, key: randomUUID(), session: null },
            ],
          });
        case "advance":
          return yield* save({
            attempts: change.attempts.map((a) =>
              a.step === run.step ? { ...a, accepted: true } : a,
            ),
            run: change.steps[run.step + 1] ? { ...run, step: run.step + 1, slot: 0 } : null,
          });
        case "launch": {
          const a = action.attempt;
          const step = change.steps[a.step],
            agent = step?.sessions[a.slot];
          if (!step || !agent) return yield* fail("Missing assignment.");
          if (run.cancel && (yield* starts.read(actor, a.key)).state === "unknown") {
            return yield* save({ attempts: change.attempts.filter((t) => t.key !== a.key) });
          }
          const model = agent.model || change.model;
          const session = {
            harness: agent.harness,
            mode: "protocol" as const,
            label: agent.name,
            autoLand: false,
          };
          const request = new StartSessionRequest({
            key: a.key,
            target: tree
              ? { _tag: "Worktree", worktreeId: tree.id, session }
              : { _tag: "Project", projectId: id, session: { ...session, name: null, base: null } },
            launch: {
              mode: "protocol",
              prompt: instructions(change.goal, step, a.slot),
              ...(model ? { model } : {}),
            },
          });
          const outcome = yield* Effect.result(starts.start(actor, request, tree));
          if (Result.isFailure(outcome))
            return yield* fail(
              "Couldn’t start " +
                agent.name +
                ". Check the model, agent login and worktree, then retry.",
            );
          const made = outcome.success;
          if (made.projectId !== id || (tree && made.worktreeId !== tree.id))
            return yield* fail("The session is in another worktree.");
          return yield* save({
            worktree: made.worktreeId,
            attempts: change.attempts.map((t) =>
              t.key === a.key ? { ...t, session: made.id } : t,
            ),
          });
        }
      }
    });
    const sweep = Effect.gen(function* () {
      const ids = yield* maps.runningFeatureMaps();
      yield* Effect.forEach(
        ids,
        (id) =>
          Effect.gen(function* () {
            const { map } = yield* maps.featureMap(id);
            for (const c of map.changes) if (c.run) yield* tick(id, c.id);
          }),
        { concurrency: 4, discard: true },
      );
    });
    yield* Effect.forkScoped(
      sweep.pipe(
        catchUnlessInterrupted(() =>
          Effect.logWarning("Could not advance feature workflows. Retrying."),
        ),
        Effect.repeat(Schedule.spaced("2 seconds")),
      ),
    );
  }),
);
