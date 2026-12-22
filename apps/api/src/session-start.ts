import {
  BudgetExceeded,
  deviceIdOf,
  HarnessLayoutRefused,
  LaunchRequest,
  NotFound,
  WorktreeNotFound,
  SessionAgentLive,
  SessionMovedOn,
  StoreFailure,
  RemovalInProgress,
} from "@mend/api-contracts";
import {
  ConversationTurnsRepo,
  ConversationAdmissionsRepo,
  HarnessModelsRepo,
  ProjectsRepo,
  type PreviewsRepo,
  type PreviewTailnetPortsRepo,
  SessionsRepo,
  SessionLaunchRecordsRepo,
  SettingsRepo,
  RemovalFencesRepo,
  SessionListsRepo,
  SessionExecutorsRepo,
  SessionLifecycleRepo,
} from "@mend/db";
import type { OrganizationId, ProjectId } from "@mend/domain";
import { capturedServices } from "@mend/domain/captured-services";
import {
  composeLaunchArgv,
  SETUP_SESSION_PROMPT,
  type SessionPurpose,
  PROMPTABLE_HARNESSES,
  resolveAutoLand,
  resolveAutomation,
  resolveLaunchOptions,
  WAITING_TURN_NOT_STARTED,
  withLandingGuard,
  type HarnessLayout,
  type ComputePlacementTarget,
  type Session,
  type SessionOrigin,
  type Worktree,
  type HistoryAdmissionRefusedError,
} from "@mend/domain/workbench";
import { JobRunner } from "@mend/jobs";
import {
  ComputePlacement,
  Expected,
  NoLiveAgent,
  Restart,
  startFromBase,
  type LaunchOver,
  SessionCreateActions,
  LaunchActions,
} from "@mend/sessions";
import { Cause, Duration, Effect, Fiber, Layer, Option } from "effect";
import * as Context from "effect/Context";

import { type Actor, ProjectAccess } from "./access.ts";
import { Budgets, budgetMessage } from "./budgets.ts";
import { engineFailureAsStoreFailure } from "./engine-failure.ts";
import { PreviewSetupConfig } from "./preview-config.ts";
import { fixedProjectPreviewOrigin } from "./preview-urls.ts";
import { refuseStartWhileRemoving } from "./removal.ts";
import { budgetExceeded, requireSessionRoom } from "./session-budgets.ts";

/** The worktree and conversation to provision: the create route's payload, plus its origin. */
export interface CreateSessionInput {
  readonly harness: string;
  readonly label: string | null;
  /** An existing worktree name joins it; an unused one creates it; null derives one. */
  readonly name: string | null;
  /** Branch or sha to base the worktree on; null = the project's default branch. */
  readonly base: string | null;
  /** `mend` for the HTTP API, `slack` for a mention. Stamped on the session at provision. */
  readonly origin: SessionOrigin;
  /**
   * The session's own "Land when a turn completes" (docs/adr/0007-landing.md): `--land` /
   * `--no-land`, or a Slack request's `autopr=`. Absent or null follows the project.
   */
  readonly autoLand?: boolean | null;
  readonly purpose?: SessionPurpose;
  /**
   * The instance operator's layout for a worktree this start creates (docs/adr/0016, decision
   * 14). Refused for anyone else, and on an existing worktree whose layout differs.
   */
  readonly harnessLayout?: HarnessLayout;
  /** Session-level compute placement override (`server` or a specific paired node, ADR 0030). */
  readonly placement?: ComputePlacementTarget | null;
}

/**
 * How long `POST /sessions/:id/launch` waits for the launch before it answers with the session as
 * it stands (docs/adr/0002, "A launch answers promptly"). A launch that has not reached its agent
 * by then goes on in the background: the session reads `starting`, its summary says where the
 * launch stands (`waiting · the previous session in this worktree is saving`, `building the
 * workspace image …`, `booting`), and it moves to `running` or settles `failed` with the reason.
 */
export const LAUNCH_ANSWER_WINDOW = Duration.seconds(30);

/** What a session reads when its launch broke on the server, not on a refusal. */
const LAUNCH_BROKE = "Mend couldn't launch this session. The server log has the detail.";

/** How a caller of `launchAs` waits. */
export interface LaunchAnswer {
  /**
   * Answer with the session as it stands once this has passed; the launch goes on. Absent: wait
   * for the launch to end, whatever it takes (Slack, which reports through its own messages).
   */
  readonly within?: Duration.Duration;
  /** Paired device id of the calling credential, for per-device compute placement defaults. */
  readonly deviceId?: string | null;
  /**
   * Run once the launch is admitted, before it awaits anything: the opening turn is being
   * recorded then (SLNT-1237). A start that answers as soon as its launch is under way waits on it.
   */
  readonly onAdmitted?: Effect.Effect<void>;
  /**
   * When the account has its `accountLaunchesInFlight` starting already: `now` (absent) refuses the
   * launch, and the session it would have started settles in the budget's words, never left reading
   * Starting; `when-free` waits for one of them to end, for a start nobody is waiting on.
   */
  readonly slot?: "now" | "when-free";
}

/** A new session in an existing worktree: the worktree create route's payload. */
export interface CreateInWorktreeInput {
  readonly harness: string;
  readonly label: string | null;
  readonly autoLand: boolean | null;
  readonly placement?: ComputePlacementTarget | null;
}

/** Provision, then launch: what Slack asks for in one step. */
export interface StartSessionInput {
  readonly projectId: ProjectId;
  readonly session: CreateSessionInput;
  readonly launch: LaunchRequest;
}

/** Why a session was not made: unseen, refused by the project, a budget or its harness layout. */
type CreateError =
  | NotFound
  | StoreFailure
  | BudgetExceeded
  | HarnessLayoutRefused
  | RemovalInProgress;

/** Why a made session's launch did not go: it moved on, its agent is live, or it was refused. */
type LaunchError =
  | NotFound
  | StoreFailure
  | BudgetExceeded
  | SessionMovedOn
  | SessionAgentLive
  | HistoryAdmissionRefusedError;

/**
 * What a launch may launch over (SLNT-167): the attempt its caller saw wins; else `restart`
 * replaces a live agent; else a live or starting agent refuses it.
 */
const launchOverOf = (request: LaunchRequest): LaunchOver =>
  request.expected !== undefined
    ? Expected(request.expected.settledAt)
    : request.restart === true
      ? Restart
      : NoLiveAgent;

export const settleIfUnlaunched = Effect.fnUntraced(function* (
  repos: {
    readonly sessions: SessionsRepo["Service"];
    readonly executors: SessionExecutorsRepo["Service"];
    readonly lifecycle: SessionLifecycleRepo["Service"];
  },
  session: Session,
  summary: string,
) {
  const { sessions, executors, lifecycle } = repos;
  const current = yield* sessions
    .byId(session.id)
    .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(null)));
  if (
    current === null ||
    current.status !== "starting" ||
    current.settledAt !== null ||
    current.sealantWorkspaceId !== null ||
    current.sealantRunId !== null ||
    (yield* executors.executorCreateOf(session.id)) !== null
  ) {
    return;
  }
  yield* lifecycle.settle(session.id, "failed", summary);
});

/**
 * The implementation, over the services it reads. Built once by `SessionStart.layer`; the HTTP
 * handlers, the queue, client starts and Slack all yield the one `SessionStart`.
 */
const make: Effect.Effect<
  SessionStart["Service"],
  never,
  | SessionStartRequirements
  | PreviewTailnetPortsRepo
  | PreviewsRepo
  | SessionExecutorsRepo
  | SessionLaunchRecordsRepo
  | SessionLifecycleRepo
  | SessionListsRepo
  | SessionsRepo
> = Effect.gen(function* () {
  const access = yield* ProjectAccess;
  const computePlacement = yield* ComputePlacement;
  const sessionCreateActions = yield* SessionCreateActions;
  const launchActions = yield* LaunchActions;
  const { detach } = yield* LaunchActions;
  const budgets = yield* Budgets;
  const sessionLaunchRecords = yield* SessionLaunchRecordsRepo;
  const sessions = yield* SessionsRepo;
  const sessionLists = yield* SessionListsRepo;
  const sessionLifecycle = yield* SessionLifecycleRepo;
  const sessionExecutors = yield* SessionExecutorsRepo;
  const projects = yield* ProjectsRepo;
  const settingsRepo = yield* SettingsRepo;
  const jobs = yield* JobRunner;
  const conversationTurns = yield* ConversationTurnsRepo;
  const conversationAdmissions = yield* ConversationAdmissionsRepo;
  const harnessModels = yield* HarnessModelsRepo;
  const fences = yield* RemovalFencesRepo;
  const previewContext = yield* capturedServices<
    PreviewsRepo | PreviewTailnetPortsRepo | PreviewSetupConfig
  >();

  /**
   * Whether the session's opening turn carries the prompt guard (docs/adr/0007-landing.md,
   * "Questions do not open pull requests"): every Slack request, and any session that lands by
   * itself. Only the opening turn does: a resumed conversation heard it already.
   */
  const guardsLanding = Effect.fnUntraced(function* (session: Session) {
    if (session.purpose === "setup") return false;
    if (session.origin !== "slack") {
      const project = yield* projects.byId(session.projectId);
      const settings = yield* settingsRepo.forPerson(project.organizationId, session.ownerUserId);
      const on = resolveAutoLand({
        origin: session.origin,
        project: project.autoLand,
        settings: settings.autoLand,
        session: session.autoLand,
        slack: false,
      });
      if (!on) return false;
    }
    return (yield* conversationTurns.listTurns(session.id).pipe(Effect.orDie)).length === 0;
  });

  const checkPlacement = Effect.fnUntraced(function* (
    actor: Actor,
    organizationId: OrganizationId,
    placement: ComputePlacementTarget | null | undefined,
  ) {
    yield* computePlacement
      .resolveForLaunch({
        session: { ownerUserId: actor.userId, requestedPlacement: placement ?? null },
        organizationId,
        launcherUserId: actor.userId,
        deviceId:
          "credential" in actor && actor.credential !== null
            ? (deviceIdOf(actor.credential) ?? null)
            : null,
      })
      .pipe(
        Effect.asVoid,
        Effect.catchTag("LaunchRefusedError", (error) =>
          Effect.fail(new StoreFailure({ message: error.message })),
        ),
      );
  });

  const createAs = Effect.fn("SessionStart.createAs")(function* (
    actor: Actor,
    projectId: ProjectId,
    input: CreateSessionInput,
  ) {
    const userId = actor.userId;
    const project = yield* access.projectAs(actor, projectId);
    if (input.purpose === "setup" && input.name !== null) {
      return yield* new StoreFailure({
        message: "A setup session needs a new anonymous worktree; start it without a name.",
      });
    }
    // The harness layout is the operator's to choose, for the benchmark (docs/adr/0016).
    if (input.harnessLayout !== undefined && !(yield* access.isOperator(userId))) {
      return yield* new HarnessLayoutRefused({
        message: "harnessLayout is for the instance operator; start the session without it",
      });
    }
    // After authorization, before the worktree exists: a refusal leaves nothing behind.
    yield* requireSessionRoom(userId, project.organizationId).pipe(
      Effect.provideService(Budgets, budgets),
      Effect.provideService(SessionListsRepo, sessionLists),
    );
    yield* refuseStartWhileRemoving({ projectId, worktreeId: null }).pipe(
      Effect.provideService(RemovalFencesRepo, fences),
    );
    yield* checkPlacement(actor, project.organizationId, input.placement);
    // Ownership is stamped at provision: launches apply the OWNER's dotfiles.
    return yield* sessionCreateActions
      .provision({
        projectId,
        harness: input.harness,
        label: input.label ?? (input.purpose === "setup" ? "Set up this project" : null),
        name: input.name,
        start: startFromBase(input.base),
        ownerUserId: userId,
        origin: input.origin,
        autoLand: input.purpose === "setup" ? false : (input.autoLand ?? null),
        ...(input.purpose === undefined ? {} : { purpose: input.purpose }),
        ...(input.harnessLayout === undefined ? {} : { harnessLayout: input.harnessLayout }),
        ...(input.placement === undefined ? {} : { requestedPlacement: input.placement }),
      })
      .pipe(
        Effect.catchTag("HarnessLayoutNotAppliedError", (error) =>
          Effect.fail(new HarnessLayoutRefused({ message: error.message })),
        ),
        Effect.catchTag("ProjectNotFoundError", () => Effect.fail(new NotFound({ id: projectId }))),
        Effect.catchTag("GitError", (error) =>
          Effect.fail(
            new StoreFailure({
              message: error.stderr,
              ...(error.unknownBase === undefined ? {} : { unknownBase: error.unknownBase }),
            }),
          ),
        ),
        Effect.catchTags({
          WorktreeNameTakenError: (error) =>
            Effect.fail(new StoreFailure({ message: error.message })),
          // A base start makes no handoff.
          HandoffReplayedError: Effect.die,
          WorktreeStartUnsupportedError: (error) =>
            Effect.fail(new StoreFailure({ message: error.message })),
        }),
        Effect.catchTag("WorktreeBaseConflictError", (error) =>
          Effect.fail(
            new StoreFailure({
              message: `worktree "${error.name}" is based on ${error.baseRef ?? "its pinned commit"} — joining with base "${error.requestedBase}" would silently re-base it; drop the base to join as it stands`,
            }),
          ),
        ),
      );
  });

  const createInWorktreeAs = Effect.fn("SessionStart.createInWorktreeAs")(function* (
    actor: Actor,
    worktree: Worktree,
    input: CreateInWorktreeInput,
  ) {
    yield* refuseStartWhileRemoving({
      projectId: worktree.projectId,
      worktreeId: worktree.id,
    }).pipe(Effect.provideService(RemovalFencesRepo, fences));
    const project = yield* projects
      .byId(worktree.projectId)
      .pipe(
        Effect.catchTag("ProjectNotFoundError", (error) =>
          Effect.fail(new WorktreeNotFound({ id: error.projectId })),
        ),
      );
    yield* checkPlacement(actor, project.organizationId, input.placement);
    return yield* sessionCreateActions
      .provisionSessionIn(worktree.id, {
        harness: input.harness,
        label: input.label,
        ownerUserId: actor.userId,
        autoLand: input.autoLand,
        ...(input.placement === undefined ? {} : { requestedPlacement: input.placement }),
      })
      .pipe(
        Effect.catchTag("WorktreeNotFoundError", () =>
          Effect.fail(new WorktreeNotFound({ id: worktree.id })),
        ),
        Effect.catchTag("ProjectNotFoundError", (error) =>
          Effect.fail(new WorktreeNotFound({ id: error.projectId })),
        ),
        // A project Mend refuses (SHA-256, reftable): the reason, as the person reads it.
        Effect.catchTag("GitError", (error) =>
          Effect.fail(new StoreFailure({ message: error.stderr })),
        ),
      );
  });

  // What waited for its agent (SLNT-1237) ends with the start: nothing will take it now.
  const settleUnlaunched = (session: Session, message: string) =>
    settleIfUnlaunched(
      { sessions, executors: sessionExecutors, lifecycle: sessionLifecycle },
      session,
      `launch failed: ${message}`,
    ).pipe(
      Effect.andThen(sessions.byId(session.id)),
      Effect.flatMap((settled) =>
        settled.settledAt === null
          ? Effect.void
          : conversationAdmissions.endWaitingTurns(session.id, {
              status: "failed",
              error: WAITING_TURN_NOT_STARTED,
            }),
      ),
    );

  const launchAs = Effect.fnUntraced(function* (
    userId: string,
    session: Session,
    request: LaunchRequest,
    answer: LaunchAnswer = {},
  ) {
    if (request.mode === "protocol" && request.argv !== undefined) {
      return yield* new StoreFailure({
        message: "Protocol launches use the supported harness adapter and cannot take argv.",
      });
    }
    const openingSetup =
      session.purpose === "setup" &&
      session.startedAt === null &&
      (yield* conversationTurns.listTurns(session.id).pipe(Effect.orDie)).length === 0;
    if (
      openingSetup &&
      (request.argv !== undefined || !PROMPTABLE_HARNESSES.has(session.harness))
    ) {
      return yield* new StoreFailure({
        message:
          "A setup session needs a supported agent and structured launch options so Mend can supply its first message.",
      });
    }
    const fixedOrigin = openingSetup
      ? yield* fixedProjectPreviewOrigin(session.projectId).pipe(
          Effect.provideContext(previewContext),
        )
      : null;
    const fixedNote =
      fixedOrigin === null
        ? ""
        : `\n\n## Project preview reported by Mend\n\nThe fixed preview origin reported by Mend is ${fixedOrigin}. Use this exact origin plus the app's actual callback paths in .mend/verify.md's provider registration rows. It serves the project's explicitly selected target, which may differ from this setup worktree. Do not switch or start its target during setup. Still record the separate localhost callback rows and mend service connect <service> --port <local-port> instructions. Never include tickets, cookies or secret values.`;
    const ownNote = request.prompt?.trim() ?? "";
    const composed = openingSetup
      ? new LaunchRequest({
          ...request,
          prompt:
            SETUP_SESSION_PROMPT +
            fixedNote +
            (ownNote === "" ? "" : `\n\n## The person's own note\n\n${ownNote}`),
        })
      : request;
    // The model and effort the session runs on (docs/models-audit.md): the request's, else what
    // the session was started with (a Slack follow-up relaunching a settled session names none),
    // else the harness's catalog default; the effort clamped to what that model takes. A verbatim
    // argv is the person's own command and names its own model, so nothing is resolved for it.
    const resolved =
      composed.argv === undefined
        ? resolveLaunchOptions(yield* harnessModels.forHarness(session.harness, userId), {
            model: composed.model ?? session.model,
            effort: composed.effort ?? session.effort,
          })
        : null;
    const input: LaunchRequest =
      resolved === null
        ? composed
        : new LaunchRequest({
            ...composed,
            ...(resolved.model === null ? { model: undefined } : { model: resolved.model }),
            ...(resolved.effort === null ? { effort: undefined } : { effort: resolved.effort }),
          });
    // Verbatim argv wins only for PTY mode. Protocol flags and turn settings are split by the
    // server because model and effort ride on provider turns, not the long-lived process argv.
    const argv = input.argv ?? composeLaunchArgv(session.harness, input);
    const prompt = input.prompt?.trim() ?? "";
    // The protocol opening turn is the one Mend composes; a PTY argv is the person's own.
    const guarded =
      input.mode === "protocol" &&
      prompt !== "" &&
      (yield* guardsLanding(session).pipe(
        Effect.catchTag("ProjectNotFoundError", () => Effect.succeed(false)),
      ));
    const inlineNamePrompt =
      input.argv === undefined && prompt !== "" && PROMPTABLE_HARNESSES.has(session.harness)
        ? prompt
        : null;
    // Session auto-naming: queue the namer at launch so a label appears in
    // lists while the session still runs. A composed start knows the first
    // prompt already, so the namer runs immediately on it; a bare launch
    // keeps the delayed first attempt + spaced retries that cover "the
    // user hasn't typed the first prompt yet". The worker re-checks
    // label/setting and no-ops when either changed. Best-effort — a
    // launch never fails because naming could not queue.
    const queueAutoName = Effect.gen(function* () {
      if (session.label !== null) return;
      const project = yield* projects.byId(session.projectId);
      const settings = yield* settingsRepo.forPerson(project.organizationId, session.ownerUserId);
      if (!resolveAutomation(project.autoName, settings.autoName)) return;
      yield* jobs.enqueue({
        name: "name-session",
        payload:
          inlineNamePrompt === null
            ? { sessionId: session.id }
            : { sessionId: session.id, firstUserTurn: inlineNamePrompt },
        idempotencyKey: `name-session:${session.id}`,
        startAfterSeconds: inlineNamePrompt === null ? 45 : 0,
        retryDelaySeconds: 30,
        retryLimit: 6,
        // Runs and retries for minutes after the start answered: its own traces (SLNT-1393).
        trace: "link",
      });
    }).pipe(
      Effect.catch((error) =>
        Effect.annotateLogs(Effect.logWarning("auto-name enqueue failed; continuing", error), {
          sessionId: session.id,
        }),
      ),
      Effect.asVoid,
    );
    // Inline naming has no transcript dependency and a first launch can take minutes: it is
    // enqueued as the launch is admitted, so the label lands while the workspace still
    // provisions, and a refused launch names nothing from its prompt (SLNT-167).
    const nameOnAdmission = (inlineNamePrompt === null ? Effect.void : queueAutoName).pipe(
      Effect.andThen(answer.onAdmitted ?? Effect.void),
    );
    const over = launchOverOf(request);
    // A PTY launch's model and effort, recorded once it is admitted (a protocol launch records its
    // own). A verbatim argv names its own flags, which Mend did not resolve: the row says so with
    // null.
    const launch =
      input.mode === "protocol"
        ? launchActions.launchProtocol(
            session.id,
            guarded ? { ...input, prompt: withLandingGuard(prompt) } : input,
            userId,
            undefined,
            undefined,
            { over, onAdmitted: nameOnAdmission, deviceId: answer.deviceId ?? null },
          )
        : launchActions.launch(session.id, argv, {
            over,
            deviceId: answer.deviceId ?? null,
            onAdmitted: Effect.suspend(() =>
              sessionLaunchRecords.setLaunchOptions(
                session.id,
                resolved ?? { model: null, effort: null },
              ),
            ).pipe(Effect.andThen(nameOnAdmission)),
          });
    // A launch holds a platform workspace build for minutes. One account starts a bounded
    // number at once; a launch already under way is never touched. The slot is held for the
    // launch's whole course, in the background too: it is taken and given back inside the
    // detached fiber, never by the caller's answer.
    const attempt = launch.pipe(
      Effect.tap(() => (inlineNamePrompt === null ? queueAutoName : Effect.void)),
      Effect.catchTag("SessionNotFoundError", () => Effect.fail(new NotFound({ id: session.id }))),
      Effect.catchTag("LegacyBenchReadOnlyError", () =>
        Effect.fail(new StoreFailure({ message: "Legacy bench sessions are review-only." })),
      ),
      Effect.catchTag("ProjectNotFoundError", () => Effect.fail(new NotFound({ id: session.id }))),
      engineFailureAsStoreFailure,
      Effect.catchTag("ProtocolHarnessUnsupportedError", (error) =>
        Effect.fail(new StoreFailure({ message: error.message })),
      ),
      Effect.catchTags({
        SessionMovedOnError: (error) =>
          Effect.fail(
            new SessionMovedOn({
              sessionId: session.id,
              status: error.status,
              settledAt: error.settledAt,
              reason: error.reason,
              message: error.message,
            }),
          ),
        SessionAgentLiveError: (error) =>
          Effect.fail(
            new SessionAgentLive({
              sessionId: session.id,
              status: error.status,
              settledAt: error.settledAt,
              message: error.message,
            }),
          ),
      }),
      // A launch that ends without its agent never leaves the session reading Starting: a
      // refusal settles it in the refusal's words, a defect in the server's, logged here since
      // nothing may be waiting for it. An interruption is the engine shutting down, whose
      // restart picks the session up.
      Effect.onError((cause) => {
        if (Cause.hasInterruptsOnly(cause)) return Effect.void;
        const refusal = Cause.findErrorOption(cause);
        if (Option.isSome(refusal)) {
          return refusal.value._tag === "StoreFailure"
            ? settleUnlaunched(session, refusal.value.message).pipe(
                Effect.ignore({
                  log: "Warn",
                  message: "session start: settle unlaunched failed; skipped",
                }),
              )
            : Effect.void;
        }
        return Effect.logError("session start: the launch broke").pipe(
          Effect.annotateLogs({ sessionId: session.id, cause: Cause.pretty(cause) }),
          Effect.andThen(
            settleUnlaunched(session, LAUNCH_BROKE).pipe(
              Effect.ignore({
                log: "Warn",
                message: "session start: settle unlaunched failed; skipped",
              }),
            ),
          ),
        );
      }),
    );
    // A start with no slot never ran its launch, which settles a session it fails: the new
    // session it would have started settles here instead, in the budget's words.
    const running =
      answer.slot === "when-free"
        ? budgets.withLaunchSlotWhenFree(userId, attempt)
        : budgets.withLaunchSlot(userId, attempt).pipe(
            Effect.tap((launched) =>
              launched === null
                ? settleUnlaunched(
                    session,
                    budgetMessage(
                      "accountLaunchesInFlight",
                      budgets.limits.accountLaunchesInFlight,
                    ),
                  ).pipe(
                    Effect.ignore({
                      log: "Warn",
                      message: "session start: settle unlaunched failed; skipped",
                    }),
                  )
                : Effect.void,
            ),
          );
    // Detached from the caller: a client that goes away, or an answer given before the launch
    // ended, never cuts the launch short.
    // Its own span, parented on the caller's explicitly: it outlives the request that started it.
    const caller = yield* Effect.option(Effect.currentParentSpan);
    const fiber = yield* detach(
      running.pipe(
        Effect.withSpan("mend.session.launch", {
          ...(Option.isSome(caller) ? { parent: caller.value } : {}),
          attributes: { "mend.session_id": session.id },
        }),
      ),
    );
    const answered =
      answer.within === undefined
        ? Option.some(yield* Fiber.join(fiber))
        : yield* Fiber.join(fiber).pipe(Effect.timeoutOption(answer.within));
    if (Option.isNone(answered)) {
      // Still under way: the session as it stands, which says where the launch is.
      return yield* sessions
        .byId(session.id)
        .pipe(
          Effect.catchTag("SessionNotFoundError", () =>
            Effect.fail(new NotFound({ id: session.id })),
          ),
        );
    }
    if (answered.value === null) {
      return yield* budgetExceeded("accountLaunchesInFlight", budgets.limits);
    }
    return answered.value;
  });

  const startAs = Effect.fnUntraced(function* (actor: Actor, input: StartSessionInput) {
    const session = yield* createAs(actor, input.projectId, input.session);
    const deviceId =
      "credential" in actor && actor.credential !== null
        ? (deviceIdOf(actor.credential) ?? null)
        : null;
    return yield* launchAs(actor.userId, session, input.launch, { deviceId });
  });

  return SessionStart.of({
    createAs,
    createInWorktreeAs,
    launchAs,
    settleUnlaunched: (session: Session, message: string) =>
      settleUnlaunched(session, message).pipe(
        Effect.catchTag("SessionNotFoundError", () => Effect.void),
      ),
    startAs,
  });
});

/**
 * Starting a session, as a given account (docs/adr/0006-slack.md, "Slack starts sessions through
 * the same path as everyone else"). The HTTP routes call the two halves with the caller's id;
 * Slack calls `startAs` with the linked user's id. One implementation, one set of checks.
 *
 * `createAs` authorizes the project and the session budget before the worktree exists, so a
 * refusal leaves nothing behind. `launchAs` takes a session its caller already authorized to
 * steer: the HTTP route resolves it through `SessionSteering`, and `startAs` launches the session
 * it just provisioned for the same account, which owns it.
 */
export class SessionStart extends Context.Service<
  SessionStart,
  {
    readonly createAs: (
      actor: Actor,
      projectId: ProjectId,
      input: CreateSessionInput,
    ) => Effect.Effect<Session, CreateError>;
    /** A new session in a worktree the caller already resolved, and so may see. */
    readonly createInWorktreeAs: (
      actor: Actor,
      worktree: Worktree,
      input: CreateInWorktreeInput,
    ) => Effect.Effect<Session, WorktreeNotFound | StoreFailure | RemovalInProgress>;
    readonly launchAs: (
      userId: string,
      session: Session,
      input: LaunchRequest,
      answer?: LaunchAnswer,
    ) => Effect.Effect<Session, LaunchError>;
    /**
     * End a session whose launch never got under way: failed, with `launch failed: <message>`,
     * and what waited for its agent with it. A session that launched is left as it is.
     */
    readonly settleUnlaunched: (session: Session, message: string) => Effect.Effect<void>;
    /** Project access, the session budget, provision, the launch slot, launch, the auto-namer. */
    readonly startAs: (
      actor: Actor,
      input: StartSessionInput,
    ) => Effect.Effect<Session, CreateError | LaunchError>;
  }
>()("@mend/api-server/SessionStart") {
  static readonly layer: Layer.Layer<
    SessionStart,
    never,
    SessionStartRequirements | SessionExecutorsRepo | SessionLifecycleRepo | SessionListsRepo
  > = Layer.effect(SessionStart, make);
}

/** What `SessionStart` reads: the services the root provides it, once for every caller. */
type SessionStartRequirements =
  | ComputePlacement
  | ConversationTurnsRepo
  | ConversationAdmissionsRepo
  | Budgets
  | HarnessModelsRepo
  | JobRunner
  | ProjectAccess
  | ProjectsRepo
  | PreviewsRepo
  | PreviewTailnetPortsRepo
  | PreviewSetupConfig
  | RemovalFencesRepo
  | SessionCreateActions
  | LaunchActions
  | SessionsRepo
  | SessionLaunchRecordsRepo
  | SettingsRepo;
