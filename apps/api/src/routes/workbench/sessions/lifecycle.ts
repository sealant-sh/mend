import {
  MendApi,
  SessionActive,
  NotFound,
  StoreFailure,
  RemovalReport,
  CurrentUser,
  deviceIdOf,
  NothingUnsaved,
  StopSessionRunning,
  SessionStopPreview,
  StopSessionService,
  SessionServicesStopped,
  HandoffUnsupported,
} from "@mend/api-contracts";
import {
  SessionsRepo,
  SessionListsRepo,
  ProjectsRepo,
  SessionProcessesRepo,
  ServicesRepo,
  ServiceForwardsRepo,
  AuditEventsRepo,
  UsersRepo,
  ConversationItemsRepo,
  HarnessModelsRepo,
  FollowUpsRepo,
  ReviewCommentsRepo,
  WorktreeChangesRepo,
} from "@mend/db";
import type { ReviewCommentId } from "@mend/domain";
import {
  isAgentProcessKind,
  captureStatusLine,
  captureDiscardAuditData,
  requestOfTurn,
  sessionTitleFrom,
  resolveLaunchOptions,
  runsInTerminal,
  followUpInstruction,
  type ReviewComment,
  type Session,
} from "@mend/domain/workbench";
import {
  LaunchActions,
  LocalAttachTickets,
  WorktreeReads,
  ServiceActions,
  FollowUpDelivery,
} from "@mend/sessions";
import { Effect, Option, Clock } from "effect";
import { HttpApiBuilder } from "effect/http-api";

import { ProjectAccess } from "../../../access.ts";
import { CurrentEmbed } from "../../../embed-scope.ts";
import { isEngineFailure, engineFailureAsStoreFailure } from "../../../engine-failure.ts";
import { LIVE_STATES } from "../../../live-states.ts";
import { SessionStart, LAUNCH_ANSWER_WINDOW } from "../../../session-start.ts";
import { SessionSteering, requireOwnerRuns } from "../../../session-steering.ts";
import { readFailure } from "../shared.ts";
import { asStoreFailure, recordControl, resumeAgent } from "./shared.ts";

/** The sessions group's lifecycle: remove, discard, label, stop, mode switch, resume, launch and follow-ups. */

export const removeHandler = HttpApiBuilder.handler(MendApi, "sessions", "remove", ({ params }) =>
  Effect.gen(function* () {
    const steering = yield* SessionSteering;
    const session = yield* steering.owned(params.id);
    const sessions = yield* SessionsRepo;
    const sessionLists = yield* SessionListsRepo;
    const projects = yield* ProjectsRepo;
    const processes = yield* SessionProcessesRepo;
    const services = yield* ServicesRepo;
    const forwards = yield* ServiceForwardsRepo;
    const liveProcesses = (yield* processes.listForSession(params.id)).filter(
      (process) => process.exitedAt === null,
    );
    const serviceIds = new Set(
      (yield* services.listForSession(params.id)).map((service) => service.id),
    );
    const liveForwards = (yield* forwards.listOpen()).filter((forward) =>
      serviceIds.has(forward.serviceId),
    );
    // An agent still working is never removed from under it. An idle session — the agent
    // gone, the workspace held by a shell or by nothing — is what "remove after kill" means:
    // a stop here closes the shells and settles it, then the record goes.
    const agentLive = liveProcesses.some((process) => isAgentProcessKind(process.kind));
    if (agentLive || liveForwards.length > 0) {
      return yield* new SessionActive({ id: params.id });
    }
    let current = session;
    if (LIVE_STATES.has(current.status) || liveProcesses.length > 0) {
      const launchActions = yield* LaunchActions;
      yield* launchActions
        .stop(params.id)
        .pipe(Effect.mapError(() => new NotFound({ id: params.id })));
      current = yield* sessions
        .byId(params.id)
        .pipe(Effect.mapError(() => new NotFound({ id: params.id })));
      if (LIVE_STATES.has(current.status)) {
        return yield* new SessionActive({ id: params.id });
      }
    }
    const project = yield* projects
      .byId(session.projectId)
      .pipe(Effect.mapError(() => new NotFound({ id: session.projectId })));
    // The worktree-container split: deleting a conversation deletes the
    // conversation record only. The worktree — with its change, chain, and
    // review — is a durable place removed only by its own explicit verb
    // (DELETE /worktrees/:id). The legacy-bench diff guard still protects a
    // bench whose LAST conversation is leaving.
    if (session.harness === "shell" && session.label === "bench") {
      const siblings = yield* sessionLists.listForWorktree(session.worktreeId);
      if (siblings.every((sibling) => sibling.id === session.id)) {
        const reads = yield* WorktreeReads;
        const diff = (yield* reads
          .diffWorktree(project.id, session.worktreeId, session.baseSha)
          .pipe(Effect.mapError(readFailure))).value;
        if (diff.trim() !== "") {
          return yield* new StoreFailure({
            message:
              "This legacy bench still contains a reviewable change. Review, land or discard it before removal.",
          });
        }
      }
    }
    // The row goes after the workspace does, never before: a row removed under its own sweep
    // leaves the workspace unaddressable (and, in capture mode, whatever it has not saved).
    const removal = yield* (yield* LaunchActions)
      .removeWhenStopped(params.id)
      .pipe(Effect.mapError(() => new NotFound({ id: params.id })));
    if (removal === "removed") return new RemovalReport({ removed: true, leftover: null });
    const pending = yield* sessions.byId(params.id).pipe(Effect.option);
    const line = Option.match(pending, {
      onNone: () => null,
      onSome: (row) => captureStatusLine(row),
    });
    return new RemovalReport({
      removed: false,
      leftover: `${line ?? "workspace stopping"} · removed once its workspace has stopped`,
    });
  }),
);

export const discardUnsavedHandler = HttpApiBuilder.handler(
  MendApi,
  "sessions",
  "discardUnsaved",
  ({ params }) =>
    Effect.gen(function* () {
      // The owner's act alone, even while control is shared: it spends work, not credentials.
      const steering = yield* SessionSteering;
      const before = yield* steering.owned(params.id);
      const launchActions = yield* LaunchActions;
      const caller = yield* CurrentUser;
      const discarded = yield* launchActions
        .discardUnsavedAndStop(
          params.id,
          caller.user.name.trim() === "" ? caller.user.email : caller.user.name,
        )
        .pipe(
          Effect.catchTag("SessionNotFoundError", () =>
            Effect.fail(new NotFound({ id: params.id })),
          ),
          Effect.catchTag("NothingUnsavedError", () =>
            Effect.fail(
              new NothingUnsaved({
                sessionId: params.id,
                message: "nothing unsaved · no drain under way · stop the session instead",
              }),
            ),
          ),
          Effect.catchIf(isEngineFailure, (error) =>
            Effect.fail(
              new StoreFailure({ message: `the workspace was not stopped: ${error.message}` }),
            ),
          ),
        );
      yield* recordControl(params.id, "discard-unsaved-stop", before.sealantWorkspaceId);
      const viewer = yield* (yield* ProjectAccess).viewer(before.projectId);
      // Nothing to audit when the save under way finished first: nothing was discarded.
      if (viewer !== null && discarded.discardedAt !== null) {
        yield* (yield* AuditEventsRepo).record({
          organizationId: viewer.organizationId,
          actorUserId: viewer.userId,
          action: "session.unsaved_discarded",
          subjectType: "session",
          subjectId: params.id,
          // What Mend knew when it was asked, both times, and no count it did not observe.
          data: captureDiscardAuditData(discarded.facts, discarded.discardedAt),
        });
      }
      return discarded.session;
    }),
);

export const labelHandler = HttpApiBuilder.handler(
  MendApi,
  "sessions",
  "label",
  ({ params, payload }) =>
    Effect.gen(function* () {
      const steering = yield* SessionSteering;
      yield* steering.owned(params.id);
      const sessions = yield* SessionsRepo;
      const trimmed = payload.label === null ? null : payload.label.trim();
      yield* sessions.setLabel(params.id, trimmed === "" ? null : trimmed);
      return yield* sessions
        .byId(params.id)
        .pipe(Effect.mapError(() => new NotFound({ id: params.id })));
    }),
);

export const stopHandler = HttpApiBuilder.handler(MendApi, "sessions", "stop", ({ params }) =>
  Effect.gen(function* () {
    const steering = yield* SessionSteering;
    yield* steering.stop(params.id);
    const launchActions = yield* LaunchActions;
    const localTickets = yield* LocalAttachTickets;
    const sessions = yield* SessionsRepo;
    const caller = yield* CurrentUser;
    const beforeStop = yield* sessions.byId(params.id).pipe(Effect.option);
    yield* launchActions
      .stopSession(params.id, { kind: "person", userId: caller.user.id })
      .pipe(Effect.mapError(() => new NotFound({ id: params.id })));
    if (
      Option.isSome(beforeStop) &&
      beforeStop.value.ownerUserId !== null &&
      beforeStop.value.executorNodeId !== null
    ) {
      yield* localTickets
        .revokeForSession(
          beforeStop.value.ownerUserId,
          beforeStop.value.executorNodeId,
          params.id,
          "session-stopped",
        )
        .pipe(
          Effect.ignore({
            log: "Debug",
            message: "sessions.stop: local attach ticket revocation failed; skipped",
          }),
        );
    }
    yield* recordControl(params.id, "stop", null);
    return yield* sessions
      .byId(params.id)
      .pipe(Effect.mapError(() => new NotFound({ id: params.id })));
  }),
);

export const stopPreviewHandler = HttpApiBuilder.handler(
  MendApi,
  "sessions",
  "stopPreview",
  ({ params }) =>
    Effect.gen(function* () {
      const session = yield* (yield* ProjectAccess).session(params.id);
      const reach = yield* (yield* LaunchActions)
        .stopSessionReach(session.id)
        .pipe(Effect.mapError(() => new NotFound({ id: params.id })));
      const members = yield* (yield* SessionListsRepo).listForWorktree(session.worktreeId);
      const users = yield* UsersRepo;
      const firstMessages = yield* (yield* ConversationItemsRepo).firstMessages(
        members.flatMap((member) =>
          member.label === null && reach.runningSessions.includes(member.id) ? [member.id] : [],
        ),
      );
      const firstMessageOf = new Map<string, string>(
        firstMessages.map((message) => [message.sessionId, requestOfTurn(message.input)]),
      );
      const runningSessions: Array<StopSessionRunning> = [];
      for (const id of reach.runningSessions) {
        const member = members.find((row) => row.id === id);
        if (member === undefined) continue;
        runningSessions.push(
          new StopSessionRunning({
            sessionId: member.id,
            title: sessionTitleFrom(member, firstMessageOf.get(member.id) ?? null),
            harness: member.harness,
            status: member.status,
            ownerUserId: member.ownerUserId,
            ownerName:
              member.ownerUserId === null
                ? null
                : ((yield* users.byId(member.ownerUserId))?.name ?? null),
          }),
        );
      }
      return new SessionStopPreview({
        sessionId: session.id,
        workspace: reach.workspace,
        runningSessions,
        services: reach.services.map(
          (service) =>
            new StopSessionService({
              serviceId: service.id,
              sessionId: service.sessionId,
              name: service.name,
              port: service.workspacePort,
            }),
        ),
        observedAt: new Date(yield* Clock.currentTimeMillis),
      });
    }),
);

export const stopServiceStartsHandler = HttpApiBuilder.handler(
  MendApi,
  "sessions",
  "stopServiceStarts",
  ({ params, payload }) =>
    Effect.gen(function* () {
      const steering = yield* SessionSteering;
      yield* steering.stop(params.id);
      const caller = yield* CurrentUser;
      const ended = yield* (yield* ServiceActions)
        .stopServiceStarts(params.id, payload.name, { kind: "person", userId: caller.user.id })
        .pipe(Effect.mapError(() => new NotFound({ id: params.id })));
      return { ended };
    }),
);

export const stopServicesHandler = HttpApiBuilder.handler(
  MendApi,
  "sessions",
  "stopServices",
  ({ params }) =>
    Effect.gen(function* () {
      const steering = yield* SessionSteering;
      yield* steering.stop(params.id);
      const serviceActions = yield* ServiceActions;
      const sessions = yield* SessionsRepo;
      const caller = yield* CurrentUser;
      const stopped = yield* serviceActions
        .stopServices(params.id, { kind: "person", userId: caller.user.id })
        .pipe(Effect.mapError(() => new NotFound({ id: params.id })));
      yield* recordControl(params.id, "services-stop", null);
      const session = yield* sessions
        .byId(params.id)
        .pipe(Effect.mapError(() => new NotFound({ id: params.id })));
      return new SessionServicesStopped({ session, stopped });
    }),
);

export const switchModeHandler = HttpApiBuilder.handler(
  MendApi,
  "sessions",
  "switchMode",
  ({ params, payload }) =>
    Effect.gen(function* () {
      const steering = yield* SessionSteering;
      const session = yield* steering.owned(params.id);
      const caller = yield* CurrentUser;
      const launchActions = yield* LaunchActions;
      // A switch to a conversation continues the same session: a model or effort it names
      // wins, else the ones the session was started with, else the harness's default; the engine
      // records them once it launches (docs/models-audit.md). A switch to a terminal resumes
      // the harness natively, on the conversation's own model: nothing is resolved or rewritten.
      const resolved =
        payload.to === "protocol"
          ? resolveLaunchOptions(
              yield* (yield* HarnessModelsRepo).forHarness(session.harness, caller.user.id),
              {
                model: payload.model ?? session.model,
                effort: payload.effort ?? session.effort,
              },
            )
          : null;
      return yield* launchActions
        .switchMode(
          params.id,
          payload.to,
          {
            mode: payload.to === "protocol" ? "protocol" : "pty",
            ...(payload.prompt === undefined ? {} : { prompt: payload.prompt }),
            ...(resolved === null || resolved.model === null ? {} : { model: resolved.model }),
            ...(resolved === null || resolved.effort === null ? {} : { effort: resolved.effort }),
            ...(payload.permissionMode === undefined
              ? {}
              : { permissionMode: payload.permissionMode }),
          },
          // The words a switch opens with are its caller's turn (SLNT-1235).
          caller.user.id,
        )
        .pipe(
          Effect.catchTag("SessionNotFoundError", () =>
            Effect.fail(new NotFound({ id: params.id })),
          ),
          Effect.catchTag("ProjectNotFoundError", () =>
            Effect.fail(new NotFound({ id: params.id })),
          ),
          Effect.catchTag("ModeSwitchUnsupportedError", (error) =>
            Effect.fail(
              new HandoffUnsupported({
                sessionId: error.sessionId,
                harness: error.harness,
                to: error.to,
              }),
            ),
          ),
          Effect.catchTag("ProtocolHarnessUnsupportedError", (error) =>
            Effect.fail(
              new HandoffUnsupported({
                sessionId: params.id,
                harness: error.message,
                to: payload.to,
              }),
            ),
          ),
          Effect.catchTag("LegacyBenchReadOnlyError", () =>
            Effect.fail(new StoreFailure({ message: "Legacy bench sessions are review-only." })),
          ),
          Effect.catchTag("SessionNotLiveError", () =>
            Effect.fail(new StoreFailure({ message: "The retained workspace is not reachable." })),
          ),
          engineFailureAsStoreFailure,
        );
    }),
);

export const resumeHandler = HttpApiBuilder.handler(
  MendApi,
  "sessions",
  "resume",
  ({ params, payload }) =>
    Effect.gen(function* () {
      const steering = yield* SessionSteering;
      const session = yield* steering.session(params.id);
      // A resume relaunches the agent the session ended. Only a conversation on the same
      // harness comes back as one; anything else opens a terminal, on a prompt Mend distils when
      // the harness changes, and a terminal is the owner's (docs/adr/0013), as the engine decides.
      if (runsInTerminal(session.mode, (payload.harness ?? session.harness) !== session.harness)) {
        yield* requireOwnerRuns(session, "terminal");
      }
      return yield* resumeAgent(params.id, payload.harness, payload.fresh ?? false).pipe(
        Effect.catchTag("SessionResumeRefusedError", asStoreFailure),
      );
    }),
);

export const launchHandler = HttpApiBuilder.handler(
  MendApi,
  "sessions",
  "launch",
  ({ params, payload }) =>
    Effect.gen(function* () {
      const steering = yield* SessionSteering;
      const session = yield* steering.session(params.id);
      // A terminal launch, a verbatim argv included, runs the caller's words on the
      // workspace's login: the owner's alone (docs/adr/0013). A conversation is anyone's.
      if (payload.mode !== "protocol") yield* requireOwnerRuns(session, "terminal");
      const caller = yield* CurrentUser;
      const start = yield* SessionStart;
      // Answers within the window; a longer launch goes on and the session says where it is.
      return yield* start.launchAs(caller.user.id, session, payload, {
        within: LAUNCH_ANSWER_WINDOW,
        deviceId: deviceIdOf(caller.credential) ?? null,
      });
    }),
);

export const followUpPendingHandler = HttpApiBuilder.handler(
  MendApi,
  "sessions",
  "followUpPending",
  ({ params }) =>
    Effect.gen(function* () {
      yield* (yield* ProjectAccess).session(params.id);
      const followUps = yield* FollowUpsRepo;
      return yield* followUps.activeForSession(params.id);
    }),
);

/**
 * A follow-up's message as the server writes it, from the persisted comments the delivery names,
 * in their order: an embed grant's only way to address the agent (docs/adr/0031). A comment that
 * is missing reads as no comment; the delivery then refuses the ids as it does any other.
 */
const embedInstruction = (
  { branch, worktreeId }: Pick<Session, "branch" | "worktreeId">,
  commentIds: ReadonlyArray<ReviewCommentId>,
) =>
  Effect.gen(function* () {
    const comments = yield* ReviewCommentsRepo;
    const across = yield* (yield* WorktreeChangesRepo).acrossWorktree(worktreeId);
    const nameOf = new Map(across.map(({ change, name }) => [change.id, name]));
    // On no file, a comment on the worktree's own change is about all of it.
    const repositoryOf = ({ changeId, file }: ReviewComment) =>
      file === null && changeId === across[0]?.change.id ? null : (nameOf.get(changeId) ?? null);
    const points = yield* Effect.forEach(commentIds, (id) => comments.byId(id).pipe(Effect.option));
    return followUpInstruction(
      branch,
      points.flatMap((point) =>
        Option.isSome(point) ? [{ ...point.value, repository: repositoryOf(point.value) }] : [],
      ),
    );
  });

export const followUpDeliverHandler = HttpApiBuilder.handler(
  MendApi,
  "sessions",
  "followUpDeliver",
  ({ params, payload }) =>
    Effect.gen(function* () {
      const steering = yield* SessionSteering;
      const session = yield* steering.session(params.id);
      // A conversation takes the reviewer's follow-up as a turn. Any other session starts its
      // terminal with it, which is typing there: the owner's alone (docs/adr/0013).
      if (runsInTerminal(session.mode)) yield* requireOwnerRuns(session, "terminal");
      const caller = yield* CurrentUser;
      const delivery = yield* FollowUpDelivery;
      // From an embed grant the turn carries the comments and nothing else (docs/adr/0031): the
      // server writes the message from the persisted comments it names, and words the frame
      // sent are never read, so the frame is no channel for an arbitrary instruction.
      const embed = yield* CurrentEmbed;
      const instruction =
        embed === null ? payload.instruction : yield* embedInstruction(session, payload.commentIds);
      return yield* delivery
        .deliver({
          sessionId: params.id,
          reviewSliceId: payload.reviewSliceId,
          checkpointAId: payload.checkpointAId,
          checkpointBId: payload.checkpointBId,
          diffDigest: payload.diffDigest,
          commentIds: payload.commentIds,
          instruction,
          idempotencyKey: payload.idempotencyKey,
          // The turn is the reviewer's, so automatic landing checks it against the owner.
          author: caller.user.id,
        })
        .pipe(Effect.mapError((error) => new StoreFailure({ message: error.message })));
    }),
);
