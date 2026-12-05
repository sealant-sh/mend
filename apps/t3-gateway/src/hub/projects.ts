import { hasProvenOwner, OWNERLESS_OUTSIDE_MEND } from "@mend/domain/workbench";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";

import { MendDeviceRefused } from "../mend-client.ts";
import {
  RemovalKept,
  NOT_A_PROJECT,
  worktreeDirectoryAt,
  NOT_A_WORKTREE,
  PROJECT_NOT_LISTED,
  AMBIGUOUS_WORKTREE,
  worktreeRemovalWords,
  projectRemovalWords,
} from "../removal.ts";
import { projectShellOf } from "../shell.ts";
import type { BearerSession } from "../state.ts";
import type { ProjectCreationRequest, PersonHub } from "./api.ts";
import type { HubBase } from "./context.ts";
import type { HubState } from "./hub-state.ts";
import type { KeptChoices } from "./kept-choices.ts";
import type { KeptThreads } from "./kept-threads.ts";
import {
  CREATED_READ_RETRY,
  CREATED_SHOWN_WITHIN,
  REMOVAL_SETTLE_LOOK,
  REMOVAL_SETTLE_WAIT,
} from "./limits.ts";
import type { PublishAll } from "./publish-all.ts";
import type { RefreshLoop } from "./refresh-loop.ts";
import type { Refresh } from "./refresh.ts";
import { refused, asCommandRefusal, unanswered } from "./refusals.ts";

/**
 * Project commands: create a project, save its actions, and remove a worktree or a project
 * (decision 11).
 */
export const makeProjectCommands = (
  h: HubBase & KeptThreads & KeptChoices & HubState & PublishAll & Refresh & RefreshLoop,
) => {
  const {
    adoptedTurns,
    conversations,
    ensureLoaded,
    keeper,
    loadLock,
    locked,
    mend,
    projectReadOrder,
    projectScripts,
    projects,
    publishAll,
    refreshProject,
    removed,
    removing,
    requestRefresh,
    tokens,
    choiceState,
  } = h;
  const createProject = Effect.fn("PersonHub.createProject")(function* (
    session: BearerSession,
    request: ProjectCreationRequest,
  ) {
    if (tokens.isRefused(session.deviceToken))
      return yield* new MendDeviceRefused({ operation: "project creation" });
    if (session.mendUser.id !== keeper?.id || !session.scopes.includes("orchestration:operate"))
      return yield* refused("Project creation requires the paired person's operate scope.", true);
    yield* ensureLoaded;
    const created = yield* asCommandRefusal(
      request.kind === "scratch"
        ? mend.ensureScratchProject(session.deviceToken)
        : request.kind === "adopt"
          ? mend.adoptProject(session.deviceToken, request.name, request.source)
          : mend.createProject(session.deviceToken, request.name),
    );
    if (request.kind === "scratch" && created.scratchOwnerUserId !== session.mendUser.id)
      return yield* refused("Mend did not return this person's scratch project.");
    const shown = yield* loadLock
      .withPermits(1)(
        refreshProject(created.id).pipe(
          Effect.map(() => projects.get(created.id)?.project ?? null),
        ),
      )
      .pipe(
        Effect.catch((error) =>
          Effect.as(
            Effect.logWarning("t3 gateway could not read a created project", {
              cause: error.message,
            }),
            null,
          ),
        ),
        Effect.repeat({
          until: (project) => project !== null,
          schedule: Schedule.spaced(CREATED_READ_RETRY).pipe(
            Schedule.upTo({ duration: CREATED_SHOWN_WITHIN }),
          ),
        }),
      );
    if (shown !== null) return shown;
    // The full read is tried again until Mend answers, which brings the project into the shell.
    yield* requestRefresh("all");
    return yield* refused(
      `Mend created the project ${created.name}, but this window cannot show it yet. It appears when the window refreshes, so there is no need to create it again.`,
    );
  });
  const saveProjectScripts: PersonHub["saveProjectScripts"] = (projectId, scripts) =>
    Effect.gen(function* () {
      yield* ensureLoaded;
      if (keeper === null) {
        return yield* refused("Project actions need a paired person to keep them for.");
      }
      if (!(yield* locked(Effect.sync(() => projects.has(projectId))))) {
        return yield* refused(`No project ${projectId} in this environment.`);
      }
      yield* choiceState.setProjectScripts(keeper.id, projectId, scripts).pipe(
        Effect.tapError((error) =>
          Effect.logError("t3 gateway could not keep project actions", {
            cause: error.message,
          }),
        ),
        Effect.catch(() => refused("The gateway could not keep these project actions. Try again.")),
      );
      yield* locked(
        Effect.gen(function* () {
          if (scripts === null) projectScripts.delete(projectId);
          else projectScripts.set(projectId, scripts);
          yield* publishAll;
        }),
      );
    });
  /** Sessions of the worktree whose removal Mend has not finished: deleted, still saving. */
  const removalsUnderWay = (worktreeId: string) =>
    locked(
      Effect.sync(() =>
        Array.from(projects.values()).some((entry) =>
          entry.sessions.some(
            (session) => session.worktreeId === worktreeId && removing.has(session.id),
          ),
        ),
      ),
    );
  /**
   * Waits, at most `REMOVAL_SETTLE_WAIT`, for the worktree's deleted sessions to finish their
   * removal. t3code asks to remove the worktree right after deleting its last thread, whose stop
   * may still be saving; asked now, Mend would refuse every such yes as saving.
   */
  const settledRemovals = (worktreeId: string) =>
    Effect.gen(function* () {
      while (yield* removalsUnderWay(worktreeId)) yield* Effect.sleep(REMOVAL_SETTLE_LOOK);
    }).pipe(Effect.timeoutOrElse({ duration: REMOVAL_SETTLE_WAIT, orElse: () => Effect.void }));
  const removeWorktree: PersonHub["removeWorktree"] = (request) =>
    Effect.gen(function* () {
      yield* ensureLoaded;
      const token = request.session.deviceToken;
      const project = yield* locked(
        Effect.sync(
          () =>
            Array.from(projects.values()).find((entry) => entry.project.storePath === request.cwd)
              ?.project ?? null,
        ),
      );
      if (project === null) return yield* new RemovalKept({ reason: NOT_A_PROJECT });
      const directory = worktreeDirectoryAt(project, request.path);
      if (directory === null) return yield* new RemovalKept({ reason: NOT_A_WORKTREE });
      const listed = yield* mend
        .listWorktrees(token, project.id)
        .pipe(
          Effect.catchTag("MendNotFound", () =>
            Effect.fail(new RemovalKept({ reason: PROJECT_NOT_LISTED })),
          ),
        );
      const [worktree, ...others] = listed.filter((candidate) => candidate.directory === directory);
      // Gone already: removed, as t3code's own server answers for a path that is not there.
      if (worktree === undefined) return;
      if (others.length > 0) return yield* new RemovalKept({ reason: AMBIGUOUS_WORKTREE });
      // Decision Q8: a recorded owner never changes, so one proven here is the one Mend checks.
      if (!hasProvenOwner(worktree)) {
        return yield* new RemovalKept({ reason: OWNERLESS_OUTSIDE_MEND });
      }
      // Only the change's owner waits for a save: Mend refuses anyone else at once, by name.
      if (worktree.changeOwnerUserId === request.session.mendUser.id) {
        yield* settledRemovals(worktree.id);
      }
      const answer = yield* mend
        .removeWorktree(token, worktree.id)
        .pipe(Effect.catchTag("MendUnavailable", (error) => unanswered("worktree", error)));
      const refusal = worktreeRemovalWords(answer);
      if (refusal !== null) return yield* new RemovalKept({ reason: refusal });
      yield* requestRefresh(`project:${project.id}`);
    });
  /**
   * Mend removed the project: it and its threads leave the shell now, from Mend's answer alone,
   * and no read that began before it puts them back.
   */
  const projectRemoved = (projectId: string) =>
    locked(
      Effect.gen(function* () {
        projectReadOrder.removed(projectId);
        const previous = projects.get(projectId);
        projects.delete(projectId);
        const finished: Array<string> = [];
        for (const session of previous?.sessions ?? []) {
          conversations.delete(session.id);
          adoptedTurns.delete(session.id);
          if (removing.delete(session.id)) finished.push(session.id);
        }
        yield* removed(finished);
        yield* publishAll;
      }),
    );
  const removeProject: PersonHub["removeProject"] = (request) =>
    Effect.gen(function* () {
      yield* ensureLoaded;
      const shown = yield* locked(
        Effect.sync(() => {
          const entry = projects.get(request.projectId);
          return entry === undefined
            ? null
            : projectShellOf(
                entry.project,
                projectScripts.get(entry.project.id) ?? [],
                keeper?.id ?? "",
              );
        }),
      );
      if (shown === null) return yield* new RemovalKept({ reason: PROJECT_NOT_LISTED });
      const refusal = projectRemovalWords(
        yield* mend
          .removeProject(request.session.deviceToken, request.projectId)
          .pipe(Effect.catchTag("MendUnavailable", (error) => unanswered("project", error))),
      );
      if (refusal !== null) return yield* new RemovalKept({ reason: refusal });
      yield* projectRemoved(request.projectId);
      return { ...shown, deletedAt: DateTime.formatIso(yield* DateTime.now) };
    });
  return { createProject, removeProject, removeWorktree, saveProjectScripts };
};

export type ProjectCommands = ReturnType<typeof makeProjectCommands>;
