import {
  CurrentUser,
  SessionInboxRow,
  SharedControlPerson,
  NotFound,
  MendApi,
  SessionInboxMark,
  SessionRepositoryView,
  SessionDetail,
  StoreFailure,
} from "@mend/api-contracts";
import {
  type SessionAnnotationRow,
  ConversationRequestsRepo,
  ConversationItemsRepo,
  SessionProcessesRepo,
  ServicesRepo,
  SessionSharedControlRepo,
  SessionListsRepo,
  WorktreesRepo,
  WorktreeChangesRepo,
  SessionInboxMarksRepo,
  SessionsRepo,
  ServiceForwardsRepo,
  CheckpointsRepo,
  ChangeLandingsRepo,
  ProjectsRepo,
  SessionRepositoriesRepo,
} from "@mend/db";
import type { SessionId, WorktreeId } from "@mend/domain";
import {
  Session,
  type Project,
  type Worktree,
  sessionAsk,
  agentActivity,
  requestOfTurn,
  currentAgentProcess,
  sessionTitleFrom,
  worktreeTitle,
  isAgentProcessKind,
  holdsWorkspace,
  pullRequestsState,
} from "@mend/domain/workbench";
import {
  LaunchActions,
  ChangeActions,
  SessionCreateActions,
  LAUNCH_ADMISSION,
  TerminalActions,
} from "@mend/sessions";
import { Effect, DateTime, Duration } from "effect";
import { HttpApiBuilder } from "effect/http-api";

import { ProjectAccess } from "../../../access.ts";
import { narrowDetail } from "../../../embed-narrow.ts";
import { CurrentEmbed } from "../../../embed-scope.ts";
import { sessionControlView, SessionSteering } from "../../../session-steering.ts";
import {
  asLaunching,
  importedFactsOf,
  projectSessionVisibility,
  type ResourceLines,
  withWorkspaceFacts,
} from "../shared.ts";

/** The sessions group's reads of the inbox, the active list and one session's detail. */

const withWorkspaceFactsOf = (session: Session, lines: ResourceLines) =>
  withWorkspaceFacts([session], lines).pipe(Effect.map((rows) => rows[0] ?? session));

/** The latest of some times; null when there are none. */
const newestOf = (times: ReadonlyArray<Date | null>): Date | null =>
  times.reduce<Date | null>(
    (latest, time) => (time === null || (latest !== null && latest >= time) ? latest : time),
    null,
  );

/**
 * The one state a client that knows a single pull request shows for a worktree's several: the
 * glyph's rule (docs/adr/0032), with a conflict read as the open pull request it is.
 */
const shownState = (pullRequests: SessionAnnotationRow["pullRequests"]) => {
  if (pullRequests.length === 0) return null;
  const state = pullRequestsState(pullRequests);
  return state === "conflict" ? "open" : state === "none" ? "closed" : state;
};

/**
 * Inbox rows for `sessions`, from Mend's own rows alone: one statement per table for all of them,
 * and nothing from a worktree, a workspace or git. `members` are each worktree's listed sessions,
 * newest first (the title of a session in a worktree Mend named reads them). The worktree resource
 * lines and the per-person columns the session view carries are left to it.
 */
const inboxRowsOf = (input: {
  readonly projects: ReadonlyArray<Project>;
  readonly sessions: ReadonlyArray<Session>;
  readonly members: ReadonlyArray<Session>;
  readonly worktrees: ReadonlyArray<Worktree>;
  readonly annotations: ReadonlyArray<SessionAnnotationRow>;
}) =>
  Effect.gen(function* () {
    const sessionIds = input.sessions.map((session) => session.id);
    const launching = asLaunching((yield* LaunchActions).launchUnderWay);
    const conversationRequests = yield* ConversationRequestsRepo;
    const conversationItems = yield* ConversationItemsRepo;
    // What a running agent is doing: the newest item of only the running sessions, one index
    // step each.
    const running = input.sessions.flatMap((session) =>
      launching(session).status === "running" ? [session.id] : [],
    );
    const reader = yield* CurrentUser;
    // An unnamed session reads as its first message until Mend names it (`sessionTitleFrom`).
    const unnamed = input.sessions.flatMap((session) =>
      session.label === null ? [session.id] : [],
    );
    const [processes, liveServices, requests, newest, controlAsks, turnFacts, firstMessages] =
      yield* Effect.all(
        [
          (yield* SessionProcessesRepo).listForSessions(sessionIds),
          (yield* ServicesRepo).liveCountsForSessions(sessionIds),
          conversationRequests.oldestPendingRequests(sessionIds),
          conversationItems.newestItems(running),
          (yield* SessionSharedControlRepo).asksOnOwnSessions(reader.user.id, sessionIds),
          conversationItems.inboxTurnFacts(sessionIds),
          conversationItems.firstMessages(unnamed),
        ],
        { concurrency: "unbounded" },
      );
    const projectName = new Map<string, string>(input.projects.map((row) => [row.id, row.name]));
    const worktreeOf = new Map(input.worktrees.map((row) => [row.id, row]));
    const members = Map.groupBy(input.members, (session) => session.worktreeId);
    const processesOf = Map.groupBy(processes, (process) => process.sessionId);
    const annotationOf = new Map(input.annotations.map((row) => [row.sessionId, row]));
    const askOf = new Map(requests.map((request) => [request.sessionId, sessionAsk(request)]));
    const live = new Map<string, number>(liveServices);
    const activityOf = new Map(newest.map((item) => [item.sessionId, agentActivity(item)]));
    const turnFactsOf = new Map(turnFacts.map((fact) => [fact.sessionId, fact]));
    const firstMessageOf = new Map<string, string>(
      firstMessages.map((message) => [message.sessionId, requestOfTurn(message.input)]),
    );
    return input.sessions.map((session) => {
      const annotation = annotationOf.get(session.id);
      const shown = launching(session);
      const sessionProcesses = processesOf.get(session.id) ?? [];
      const agent = currentAgentProcess(sessionProcesses);
      const turns = turnFactsOf.get(session.id);
      const worktree = worktreeOf.get(session.worktreeId);
      const worktreeMembers = members.get(session.worktreeId) ?? [];
      return new SessionInboxRow({
        session: {
          id: shown.id,
          projectId: shown.projectId,
          worktreeId: shown.worktreeId,
          harness: shown.harness,
          label: shown.label,
          branch: shown.branch,
          status: shown.status,
          mode: shown.mode ?? null,
          ownerUserId: shown.ownerUserId,
          sharedControlEnabledAt: shown.sharedControlEnabledAt,
          sharedControlUserIds: shown.sharedControlUserIds,
          startedAt: shown.startedAt,
          settledAt: shown.settledAt,
          createdAt: shown.createdAt,
          updatedAt: shown.updatedAt,
          importedConversationWaiting: session.importedConversationWaiting,
        },
        projectName: projectName.get(session.projectId) ?? "",
        title: sessionTitleFrom(session, firstMessageOf.get(session.id) ?? null),
        worktreeName: worktree === undefined ? null : worktreeTitle(worktree, worktreeMembers),
        annotation:
          annotation === undefined
            ? null
            : {
                changeId: annotation.changeId,
                totalComments: annotation.totalComments,
                pendingFollowUp: annotation.pendingFollowUp,
                liveServices: live.get(session.id) ?? 0,
                currentAgent: agent === null ? null : { kind: agent.kind },
                fileCount: annotation.fileCount,
                pullRequestState: shownState(annotation.pullRequests),
                pullRequests: annotation.pullRequests,
              },
        ask: askOf.get(session.id) ?? null,
        sharedControlAsks: (controlAsks.get(session.id) ?? []).map(
          (person) => new SharedControlPerson(person),
        ),
        failure: shown.status === "failed" ? shown.summary : null,
        activity: shown.status === "running" ? (activityOf.get(session.id) ?? null) : null,
        // A conversation reads `running` between its turns; anything else running is on one.
        turnOpen:
          shown.status === "running" &&
          (agent?.kind !== "agent-protocol" || turns?.turnOpen === true),
        lastNewAt: newestOf([
          turns?.newestAt ?? null,
          // An agent starting is new too: a launch, or a resume of an ended session.
          ...sessionProcesses.flatMap((process) =>
            isAgentProcessKind(process.kind) ? [process.createdAt] : [],
          ),
        ]),
      });
    });
  });

/** The ended sessions the inbox lists, most recently changed first; older ones are on project pages. */
const INBOX_ENDED_SESSIONS = 100;

/** Before its first launch, an imported conversation has no workspace transcript to find. */
const visibleInboxSessions = (rows: ReadonlyArray<Session>) =>
  Effect.gen(function* () {
    const facts = yield* importedFactsOf(rows);
    const sessions = rows.map((row) => new Session({ ...row, ...facts(row) }));
    return projectSessionVisibility(sessions, false).sessions;
  });

/**
 * The caller's inbox, across every project they can see: every session not ended, the most
 * recently changed ended ones, and those they keep in the inbox or snoozed. Each read is by an
 * index and bounded, however long the history.
 */
const sessionInbox = Effect.gen(function* () {
  const caller = yield* CurrentUser;
  const projects = yield* (yield* ProjectAccess).visibleProjects();
  const sessionRows = yield* (yield* SessionListsRepo).listForInbox(
    projects.map((project) => project.id),
    caller.user.id,
    INBOX_ENDED_SESSIONS,
  );
  const sessions = yield* visibleInboxSessions(sessionRows);
  const [worktrees, annotations] = yield* Effect.all(
    [
      (yield* WorktreesRepo).listByIds([...new Set(sessions.map((session) => session.worktreeId))]),
      (yield* WorktreeChangesRepo).annotationsForSessions(sessions.map((session) => session.id)),
    ],
    { concurrency: "unbounded" },
  );
  return yield* inboxRowsOf({ projects, sessions, members: sessions, worktrees, annotations });
});

/** One inbox row, read as the list reads it; NotFound when the list would leave it out. */
const sessionInboxRow = (id: SessionId) =>
  Effect.gen(function* () {
    const access = yield* ProjectAccess;
    const session = yield* access.session(id);
    const project = yield* access.project(session.projectId);
    const [members, worktree, annotations] = yield* Effect.all(
      [
        (yield* SessionListsRepo).listForWorktree(session.worktreeId),
        (yield* WorktreesRepo)
          .byId(session.worktreeId)
          .pipe(Effect.catchTag("WorktreeNotFoundError", () => Effect.succeed(null))),
        (yield* WorktreeChangesRepo).annotationsForSessions([session.id]),
      ],
      { concurrency: "unbounded" },
    );
    const listed = yield* visibleInboxSessions(members);
    const visible = listed.find((row) => row.id === session.id);
    if (visible === undefined) return yield* new NotFound({ id });
    const [row] = yield* inboxRowsOf({
      projects: [project],
      sessions: [visible],
      members: listed,
      worktrees: worktree === null ? [] : [worktree],
      annotations,
    });
    return row ?? (yield* new NotFound({ id }));
  });

export const inboxHandler = HttpApiBuilder.handler(
  MendApi,
  "sessions",
  "inbox",
  () => sessionInbox,
);

export const inboxRowHandler = HttpApiBuilder.handler(
  MendApi,
  "sessions",
  "inboxRow",
  ({ params }) => sessionInboxRow(params.id),
);

export const resourceStatusHandler = HttpApiBuilder.handler(
  MendApi,
  "sessions",
  "resourceStatus",
  ({ params }) =>
    Effect.gen(function* () {
      const session = yield* (yield* ProjectAccess).session(params.id);
      return (yield* withWorkspaceFactsOf(session, "full")).resourceStatusLines;
    }),
);

export const inboxMarksHandler = HttpApiBuilder.handler(MendApi, "sessions", "inboxMarks", () =>
  Effect.gen(function* () {
    const caller = yield* CurrentUser;
    const rows = yield* (yield* SessionInboxMarksRepo).forUser(
      caller.user.id,
      yield* DateTime.nowAsDate,
    );
    return rows.map((row) => new SessionInboxMark(row));
  }),
);

export const setInboxMarkHandler = HttpApiBuilder.handler(
  MendApi,
  "sessions",
  "setInboxMark",
  ({ params, payload }) =>
    Effect.gen(function* () {
      const caller = yield* CurrentUser;
      yield* (yield* ProjectAccess).session(params.id);
      return new SessionInboxMark(
        yield* (yield* SessionInboxMarksRepo).set(caller.user.id, params.id, payload.mark),
      );
    }),
);

export const listActiveHandler = HttpApiBuilder.handler(
  MendApi,
  "sessions",
  "listActive",
  ({ query }) =>
    Effect.gen(function* () {
      const sessionLists = yield* SessionListsRepo;
      const sessions = yield* SessionsRepo;
      const access = yield* ProjectAccess;
      // With the people live in each executor (docs/adr/0016, decision 13), in the same query,
      // when per-person homes are possible at all; otherwise the plain read, at no cost.
      const active = yield* withWorkspaceFacts(
        yield* access.filterByProject(
          (yield* (yield* LaunchActions).personLayoutPossible())
            ? yield* sessionLists.listActiveView()
            : yield* sessionLists.listActive(),
        ),
        "list",
      );
      if (query.retained === undefined) return active;

      const ids = new Set(active.map((session) => session.id));
      const processes = yield* SessionProcessesRepo;
      for (const process of yield* processes.listLive()) {
        if (holdsWorkspace(process.kind) && !isAgentProcessKind(process.kind)) {
          ids.add(process.sessionId);
        }
      }
      const services = yield* ServicesRepo;
      const forwards = yield* ServiceForwardsRepo;
      for (const forward of yield* forwards.listOpen()) {
        const service = yield* services.byId(forward.serviceId);
        if (service !== null) ids.add(service.sessionId);
      }
      const retained = [...active];
      for (const id of ids) {
        if (retained.some((session) => session.id === id)) continue;
        const session = yield* sessions
          .byId(id)
          .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
        if (session !== null) retained.push(session);
      }
      return yield* withWorkspaceFacts(yield* access.filterByProject(retained), "list");
    }),
);

/** Every repository's landings, for a worktree of several (docs/adr/0032). */
const repositoryLandingsOf = Effect.fnUntraced(function* (worktreeId: WorktreeId) {
  const landings = yield* ChangeLandingsRepo;
  const across = yield* (yield* WorktreeChangesRepo).acrossWorktree(worktreeId);
  if (!across.some(({ name }) => name !== null)) return {};
  const repositoryLandings = yield* Effect.forEach(across, ({ change, name }) =>
    landings
      .listForChange(change.id)
      .pipe(Effect.map((rows) => ({ name: name ?? "", changeId: change.id, landings: rows }))),
  );
  return { repositoryLandings };
});

export const detailHandler = HttpApiBuilder.handler(
  MendApi,
  "sessions",
  "detail",
  ({ params, query }) =>
    Effect.gen(function* () {
      const checkpoints = yield* CheckpointsRepo;
      const changes = yield* WorktreeChangesRepo;
      const landings = yield* ChangeLandingsRepo;
      const session = yield* withWorkspaceFactsOf(
        (yield* (yield* LaunchActions).personLayoutPossible())
          ? yield* (yield* ProjectAccess).sessionView(params.id)
          : yield* (yield* ProjectAccess).session(params.id),
        query.resources === "omit" ? "none" : "full",
      );
      // Someone is looking: read the running executor's capture status (throttled, in the
      // background) so a failing snap shows now, not at the reaper's next read. The answer
      // reaches the view as a session event.
      yield* (yield* ChangeActions).refreshCaptureStatus(params.id);
      // The chain and the change belong to the worktree: this is what makes
      // slices spanning several conversations reviewable from any of them.
      const sessionCheckpoints = yield* checkpoints.listForWorktree(session.worktreeId);
      const change = yield* changes.byWorktree(session.worktreeId);
      const processes = yield* SessionProcessesRepo;
      const rows = yield* processes.listForSession(params.id);
      const viewer = yield* (yield* ProjectAccess).viewer(session.projectId);
      // The repositories the session holds beside its worktree (docs/adr/0011): each a worktree
      // of another project with a change of its own, and how far that chain has moved. Only
      // the ones whose project the caller can see: a private sibling stays private.
      const projectsRepo = yield* ProjectsRepo;
      const repositories = yield* Effect.forEach(
        yield* (yield* ProjectAccess).filterByProject(
          yield* (yield* SessionRepositoriesRepo).listForSession(params.id),
        ),
        (repository) =>
          Effect.gen(function* () {
            const project = yield* projectsRepo
              .byId(repository.projectId)
              .pipe(Effect.catchTag("ProjectNotFoundError", () => Effect.succeed(null)));
            const repositoryChange = yield* changes.byWorktree(repository.worktreeId);
            const count = yield* checkpoints.countForWorktree(repository.worktreeId);
            return new SessionRepositoryView({
              repository,
              projectName: project?.name ?? null,
              change: repositoryChange,
              checkpointsBeyondStart: Math.max(0, count - 1),
            });
          }),
      );
      const detail = new SessionDetail({
        session: asLaunching((yield* LaunchActions).launchUnderWay)(session),
        control: sessionControlView(
          session,
          viewer,
          yield* (yield* SessionCreateActions).steersPerPerson(session),
        ),
        checkpoints: sessionCheckpoints,
        change,
        repositories,
        landings: change === null ? [] : yield* landings.listForChange(change.id),
        ...(yield* repositoryLandingsOf(session.worktreeId)),
        restores: yield* checkpoints.restoresForWorktree(session.worktreeId),
        processes: rows,
        currentAgent: currentAgentProcess(rows),
        liveServices:
          (yield* (yield* ServicesRepo).liveCountsForSessions([session.id])).get(session.id) ?? 0,
        preReleaseMemory: yield* (yield* SessionCreateActions).preReleaseMemory(session.worktreeId),
        launchAdmission: LAUNCH_ADMISSION,
      });
      // An embed grant reads no other session of the worktree (docs/adr/0031).
      const embed = yield* CurrentEmbed;
      return embed === null ? detail : narrowDetail(detail, embed);
    }).pipe(
      // Clients poll this once a second while an agent starts; a read slower than that is
      // logged, to find what holds it while several workspaces start together.
      Effect.timed,
      Effect.tap(([took]) =>
        Duration.isGreaterThanOrEqualTo(took, Duration.seconds(1))
          ? Effect.logWarning("session detail read was slow").pipe(
              Effect.annotateLogs({ sessionId: params.id, ms: Duration.toMillis(took) }),
            )
          : Effect.void,
      ),
      Effect.map(([, detail]) => detail),
    ),
);

export const wakeScreenHandler = HttpApiBuilder.handler(
  MendApi,
  "sessions",
  "wakeScreen",
  ({ params }) =>
    Effect.gen(function* () {
      yield* (yield* SessionSteering).session(params.id);
      yield* (yield* TerminalActions)
        .wakeScreen(params.id)
        .pipe(
          Effect.mapError((error) =>
            error._tag === "SessionNotFoundError"
              ? new NotFound({ id: params.id })
              : new StoreFailure({ message: `The screen did not start: ${error.message}` }),
          ),
        );
    }),
);
