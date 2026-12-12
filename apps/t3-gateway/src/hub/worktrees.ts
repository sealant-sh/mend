import { posix } from "node:path";

import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { projectWorkspaceRootOf } from "../project-paths.ts";
import { readRepositorySkills } from "../repository-skills.ts";
import { worktreePathOf, byOrdinal } from "../shell.ts";
import type { WorkspaceSkills } from "../skills.ts";
import { turnSlicesOf } from "../turn-checkpoints.ts";
import type { WorktreeChange, PersonHub, CwdLocation, WorktreeFile } from "./api.ts";
import type { HubBase } from "./context.ts";
import { ThreadCommandRefused } from "./errors.ts";
import type { HubState } from "./hub-state.ts";
import type { KeptThreads } from "./kept-threads.ts";
import { TRUNCATED_MARKER } from "./model.ts";
import type { RefreshLoop } from "./refresh-loop.ts";
import { refused } from "./refusals.ts";
import type { ThreadSources } from "./thread-sources.ts";
import type { TurnDelivery } from "./turn-delivery.ts";

/**
 * Questions about a worktree: its change, a turn's diff, where a path is in it, one of its files,
 * and its skills.
 */
export const makeWorktrees = (
  h: HubBase & KeptThreads & HubState & ThreadSources & RefreshLoop & TurnDelivery,
) => {
  const {
    deliveredSkillsOf,
    ensureLoaded,
    ensureThreadLoaded,
    keeper,
    locked,
    mend,
    projects,
    providerSignals,
    sessionIdOf,
    sourceOf,
    threadSources,
    watches,
    workspaceMutationOf,
    workspaceSkills,
  } = h;
  const changeOfWorktree = (worktreePath: string) =>
    Effect.gen(function* () {
      yield* ensureLoaded;
      return yield* locked(
        Effect.sync((): WorktreeChange | null => {
          const source = threadSources().find(
            (candidate) =>
              worktreePathOf(candidate.project, candidate.session) === worktreePath ||
              (candidate.localWorktreeId === candidate.session.worktreeId &&
                projectWorkspaceRootOf(candidate.project, keeper?.id ?? "") === worktreePath),
          );
          if (source === undefined || source.changeId === null) return null;
          return { changeId: source.changeId, baseRef: source.session.baseRef };
        }),
      );
    });
  const turnDiff: PersonHub["turnDiff"] = (request) =>
    Effect.gen(function* () {
      const sessionId = sessionIdOf(request.threadId);
      yield* ensureThreadLoaded(sessionId);
      const found = yield* locked(
        Effect.sync(() => {
          const source = sourceOf(sessionId);
          return source === null
            ? null
            : {
                worktreeId: source.session.worktreeId,
                turns: source.turns.toSorted(byOrdinal),
                chain: watches.get(sessionId)?.chain ?? null,
              };
        }),
      );
      if (found === null) {
        return yield* refused(`Thread ${request.threadId} is not in this environment.`);
      }
      const token = request.session.deviceToken;
      const readChain = mend
        .worktreeCheckpoints(token, found.worktreeId)
        .pipe(Effect.catchTag("MendNotFound", () => Effect.succeed([])));
      const cached = found.chain ?? (yield* readChain);
      const turnTo = found.turns[request.toTurnCount - 1];
      // The kept chain may predate the asked turn's checkpoint: read it again for that turn.
      const chain =
        turnTo !== undefined &&
        !turnSlicesOf(sessionId, found.turns, cached).has(turnTo.id) &&
        found.chain !== null
          ? yield* readChain
          : cached;
      const slices = turnSlicesOf(sessionId, found.turns, chain);
      const sliceOf = (count: number) => {
        const turn = found.turns[count - 1];
        return turn === undefined ? undefined : slices.get(turn.id);
      };
      const to = sliceOf(request.toTurnCount);
      if (to === undefined) {
        return yield* refused(
          `Mend has no checkpoint for turn ${request.toTurnCount} of this thread yet.`,
        );
      }
      // From the start: where the thread's first turn with a checkpoint started.
      const from =
        request.fromTurnCount === 0
          ? {
              checkpoint:
                found.turns.map((turn) => slices.get(turn.id)).find((slice) => slice !== undefined)
                  ?.from ?? null,
            }
          : { checkpoint: sliceOf(request.fromTurnCount)?.to };
      if (from.checkpoint === undefined) {
        return yield* refused(
          `Mend has no checkpoint for turn ${request.fromTurnCount} of this thread.`,
        );
      }
      const range = yield* mend
        .worktreeDiff(token, found.worktreeId, {
          from: from.checkpoint?.id ?? null,
          to: to.to.id,
          ignoreWhitespace: request.ignoreWhitespace,
        })
        .pipe(
          Effect.catchTag("MendNotFound", (error) =>
            Effect.fail(new ThreadCommandRefused({ reason: error.message, authorization: false })),
          ),
        );
      // Mend renders a large slice's first files only; the client is told as t3code's own
      // server tells it of output it cut.
      return range.truncated ? `${range.diff}${TRUNCATED_MARKER}` : range.diff;
    }).pipe(Effect.scoped);
  const locationOf = (cwd: string) =>
    Effect.gen(function* () {
      yield* ensureLoaded;
      return yield* locked(
        Effect.sync((): CwdLocation | null => {
          const thread = threadSources().find(
            (candidate) => worktreePathOf(candidate.project, candidate.session) === cwd,
          );
          if (thread !== undefined) {
            return {
              projectId: thread.project.id,
              sessionId: thread.session.id,
              changeId: thread.changeId,
              branch: thread.session.branch,
              defaultBranch: thread.project.defaultBranch,
              baseRef: thread.session.baseRef,
              hasOrigin: (thread.project.originUrl ?? null) !== null,
              worktreeId: thread.session.worktreeId,
              workspaceMutation: workspaceMutationOf(thread.session.worktreeId),
            };
          }
          const entry = Array.from(projects.values()).find(
            (candidate) => projectWorkspaceRootOf(candidate.project, keeper?.id ?? "") === cwd,
          );
          const project = entry?.project;
          const local = entry?.localWorktree ?? null;
          const localSession =
            local === null
              ? undefined
              : threadSources().find((candidate) => candidate.session.worktreeId === local.id);
          return project === undefined
            ? null
            : {
                projectId: project.id,
                sessionId: localSession?.session.id ?? null,
                changeId: localSession?.changeId ?? null,
                branch: local?.branch ?? project.defaultBranch,
                defaultBranch: project.defaultBranch,
                baseRef: localSession?.session.baseRef ?? null,
                hasOrigin: (project.originUrl ?? null) !== null,
                worktreeId: local?.id ?? null,
                workspaceMutation: local === null ? null : workspaceMutationOf(local.id),
              };
        }),
      );
    });
  const worktreeFileOf = (path: string, threadId?: string) =>
    Effect.gen(function* () {
      yield* ensureLoaded;
      const normalized = posix.normalize(path).replace(/(?<=.)\/+$/, "");
      return yield* locked(
        Effect.sync((): WorktreeFile | null => {
          for (const thread of threadSources()) {
            if (threadId !== undefined && thread.session.id !== sessionIdOf(threadId)) continue;
            const checkout = worktreePathOf(thread.project, thread.session);
            const roots =
              thread.localWorktreeId === thread.session.worktreeId
                ? [checkout, projectWorkspaceRootOf(thread.project, keeper?.id ?? "")]
                : [checkout];
            const top = roots.find(
              (root) => normalized === root || normalized.startsWith(`${root}/`),
            );
            if (top === undefined) continue;
            return {
              projectId: thread.project.id,
              sessionId: thread.session.id,
              worktreeId: thread.session.worktreeId,
              relativePath: normalized.slice(top.length + 1),
              workspaceMutation: workspaceMutationOf(thread.session.worktreeId),
            };
          }
          return null;
        }),
      );
    });
  const refreshSkillsAt: PersonHub["refreshSkillsAt"] = (deviceToken, cwd) =>
    Effect.gen(function* () {
      const location = yield* locationOf(cwd);
      const project = location === null ? undefined : projects.get(location.projectId)?.project;
      if (project === undefined || location === null) return null;
      const skills = yield* deliveredSkillsOf(deviceToken, project).pipe(
        Effect.catchTag("MendNotFound", () => Effect.succeed(null)),
      );
      if (skills === null) return null;
      const workspace: WorkspaceSkills = {
        cwd,
        checkedAt: DateTime.formatIso(yield* DateTime.now),
        skills,
        repository: yield* readRepositorySkills(mend, deviceToken, location, cwd),
      };
      workspaceSkills.set(cwd, workspace);
      yield* providerSignals.publish(["skills"]);
      return workspace;
    });
  return { changeOfWorktree, locationOf, refreshSkillsAt, turnDiff, worktreeFileOf };
};

export type Worktrees = ReturnType<typeof makeWorktrees>;
