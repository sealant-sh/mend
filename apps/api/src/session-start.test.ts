import { LaunchRequest, NotFound, StoreFailure } from "@mend/api-contracts";
import {
  ConversationTurnsRepo,
  ConversationAdmissionsRepo,
  HarnessModelsRepo,
  ProjectsRepo,
  PreviewsRepo,
  PreviewTailnetPortsRepo,
  RemovalFencesRepo,
  SessionListsRepo,
  SessionLaunchRecordsRepo,
  SessionsRepo,
  SessionExecutorsRepo,
  SessionLifecycleRepo,
  SessionNotFoundError,
  SettingsRepo,
} from "@mend/db";
import {
  AgentTurnId,
  defaultSettings,
  MendSettings,
  OrganizationId,
  ProjectId,
  PreviewId,
  PreviewLabel,
  SessionId,
  SealantRunId,
  SealantWorkspaceId,
  SessionProcessId,
  WorktreeId,
} from "@mend/domain";
import {
  AgentTurn,
  HARNESS_MODEL_SEED,
  HarnessModel,
  harnessModelCatalog,
  LANDING_GUARD,
  SETUP_SESSION_PROMPT,
  Project,
  Session,
  type AutomationChoice,
  type SessionOrigin,
} from "@mend/domain/workbench";
import { JobRunner } from "@mend/jobs";
import {
  ComputePlacement,
  LaunchRefusedError,
  SessionAgentLiveError,
  SessionLaunchSetupError,
  SessionMovedOnError,
  type LaunchAdmission,
  type LaunchOver,
  LaunchActions,
  SessionCreateActions,
} from "@mend/sessions";
import { type EngineServices } from "@mend/sessions/testing";
import { GitError } from "@mend/store";
import { TestClock } from "@mend/test-ci/effect-vitest";
import { Deferred, Duration, Effect, Fiber, Layer } from "effect";
import { describe, expect, it } from "vitest";

import { makeProject, makeSession } from "../test/support/tenancy-harness.ts";
import { ProjectAccess } from "./access.ts";
import {
  Budgets,
  budgetMessage,
  DEFAULT_BUDGET_LIMITS,
  makeBudgets,
  type BudgetLimits,
} from "./budgets.ts";
import { PreviewSetupConfig, type PreviewSetup } from "./preview-config.ts";
import { PREVIEW_GATEWAY_DEFAULTS } from "./preview-gateway-settings.ts";
import { SessionStart, type StartSessionInput } from "./session-start.ts";

const ACME = OrganizationId.make("org-acme");
const PROJECT = ProjectId.make("project-acme");
const HIDDEN = ProjectId.make("project-hidden");
const SESSION = SessionId.make("session-new");

const project = new Project({
  ...makeProject({
    id: PROJECT,
    organizationId: ACME,
    visibility: "shared",
    createdByUserId: "alice",
    storePath: "/store/project-acme/repo.git",
  }),
  autoName: "on",
});

const provisioned = (
  ownerUserId: string | null,
  origin: SessionOrigin = "mend",
  autoLand: boolean | null = null,
  started: { readonly model: string | null; readonly effort: "high" | null } = {
    model: null,
    effort: null,
  },
) =>
  new Session({
    ...makeSession(SESSION, PROJECT, WorktreeId.make("worktree-new"), ownerUserId),
    harness: "claude",
    label: null,
    origin,
    autoLand,
    model: started.model,
    effort: started.effort,
    startedAt: null,
  });

const earlierTurn = new AgentTurn({
  id: AgentTurnId.make("turn-earlier"),
  sessionId: SESSION,
  processId: SessionProcessId.make("process-earlier"),
  ordinal: 0,
  author: "alice",
  input: "fix the flaky test",
  status: "completed",
  providerTurnId: null,
  error: null,
  usage: null,
  createdAt: new Date("2026-09-24T10:00:00.000Z"),
  startedAt: null,
  endedAt: null,
});

/** The seeded catalog for a harness, as the server's table holds it. */
const catalogFor = (harness: string) =>
  harnessModelCatalog(
    harness,
    (HARNESS_MODEL_SEED[harness] ?? []).map(
      (row) =>
        new HarnessModel({
          id: row.id,
          label: row.label,
          isDefault: row.isDefault,
          efforts: row.efforts ?? null,
        }),
    ),
  );

const request = (launch: ConstructorParameters<typeof LaunchRequest>[0]): StartSessionInput => ({
  projectId: PROJECT,
  session: { harness: "claude", label: null, name: null, base: null, origin: "slack" },
  launch: new LaunchRequest(launch),
});

/**
 * A start whose every effect is appended, in order, as `service.method:subject`. Only `alice`
 * sees the project; `live` is how many unsettled sessions she already owns.
 */
const startWorld = (
  options: {
    readonly limits?: Partial<BudgetLimits>;
    readonly live?: number;
    readonly fixedPreview?: boolean;
    readonly previewSetup?: PreviewSetup;
    readonly launchGate?: Deferred.Deferred<void>;
    /** Where the provisioned session says it came from, and its own landing override. */
    readonly origin?: SessionOrigin;
    readonly sessionAutoLand?: boolean | null;
    /** The project's "Land when a turn completes", and the Settings default. */
    readonly projectAutoLand?: AutomationChoice;
    readonly settingsAutoLand?: boolean;
    /** How many turns the session has had already. */
    readonly turns?: number;
    /** Alice is the instance operator. */
    readonly operator?: boolean;
    /** The row observable while launch is pending, including a deleted row. */
    readonly initial?: Session | null;
    readonly executorCreate?: string | null;
    readonly launchFailure?: SessionLaunchSetupError | SessionMovedOnError | SessionAgentLiveError;
    /** What the store said when provisioning the worktree failed. */
    readonly provisionFailure?: GitError;
    readonly launchEntered?: Deferred.Deferred<void>;
    readonly launchFinished?: Deferred.Deferred<void>;
    readonly placement?: Layer.Layer<ComputePlacement>;
  } = {},
) => {
  const effects: Array<string> = [];
  const provisions: Array<Parameters<EngineServices["sessionCreate"]["provision"]>[0]> = [];
  const settlements: Array<Parameters<SessionLifecycleRepo["Service"]["settle"]>> = [];
  const fibers: Array<Fiber.Fiber<unknown, unknown>> = [];
  /** What each engine launch was asked to launch over. */
  const launches: Array<{ readonly over: LaunchOver | undefined }> = [];
  /**
   * The engine's admission: a refusal runs nothing of the caller's; any other launch runs what
   * its caller does once admitted, before it starts anything.
   */
  const admitted = (admission: LaunchAdmission | undefined) =>
    options.launchFailure?._tag === "SessionMovedOnError" ||
    options.launchFailure?._tag === "SessionAgentLiveError"
      ? Effect.void
      : (admission?.onAdmitted ?? Effect.void);
  let current =
    options.initial === undefined
      ? new Session({ ...provisioned("alice"), status: "starting", summary: "booting" })
      : options.initial;
  const budgets = makeBudgets({ ...DEFAULT_BUDGET_LIMITS, ...options.limits });
  const note = (entry: string) => Effect.sync(() => void effects.push(entry));
  const layer = SessionStart.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ProjectAccess, {
          projectAs: ({ userId }, id) =>
            note(`access.projectAs:${userId}:${id}`).pipe(
              Effect.andThen(
                userId === "alice" && id === PROJECT
                  ? Effect.succeed(project)
                  : Effect.fail(new NotFound({ id })),
              ),
            ),
          isOperator: (userId) =>
            note(`access.isOperator:${userId}`).pipe(
              Effect.as(options.operator === true && userId === "alice"),
            ),
        }),
        Layer.succeed(Budgets, budgets),
        options.placement ?? ComputePlacement.layerServerOnly,
        Layer.mergeAll(
          Layer.mock(SessionListsRepo, {
            listUnsettledForOwner: (userId) =>
              note(`sessions.listUnsettledForOwner:${userId}`).pipe(
                Effect.as(
                  Array.from({ length: options.live ?? 0 }, (_, index) =>
                    makeSession(
                      SessionId.make(`session-live-${index}`),
                      PROJECT,
                      WorktreeId.make("worktree-live"),
                      userId,
                    ),
                  ),
                ),
              ),
            countUnsettledForOrganization: (organizationId) =>
              note(`sessions.countUnsettledForOrganization:${organizationId}`).pipe(
                Effect.as(options.live ?? 0),
              ),
          }),
          Layer.mock(SessionLaunchRecordsRepo, {
            setLaunchOptions: (id, resolved) =>
              note(`sessions.setLaunchOptions:${id}:${resolved.model}:${resolved.effort}`),
          }),
          Layer.mock(SessionsRepo, {
            byId: (id) =>
              note(`sessions.byId:${id}`).pipe(
                Effect.andThen(
                  Effect.suspend(() =>
                    current === null
                      ? Effect.fail(new SessionNotFoundError({ sessionId: id }))
                      : Effect.succeed(current),
                  ),
                ),
              ),
          }),
          Layer.mock(SessionExecutorsRepo, {
            executorCreateOf: () => Effect.succeed(options.executorCreate ?? null),
          }),
          Layer.mock(SessionLifecycleRepo, {
            settle: (id, outcome, summary) =>
              Effect.sync(() => {
                settlements.push([id, outcome, summary]);
                if (current !== null)
                  current = new Session({
                    ...current,
                    status: outcome,
                    summary,
                    settledAt: new Date("2026-09-24T10:00:00.000Z"),
                  });
              }),
          }),
        ),
        Layer.mergeAll(
          Layer.mock(LaunchActions, {
            launchUnderWay: () => false,
            launchProtocol: (sessionId, start, author, _correlation, _fresh, admission) =>
              note(
                `engine.launchProtocol:${sessionId}:${author}:${start.model ?? "-"}:${start.effort ?? "-"}:${start.prompt}`,
              ).pipe(
                Effect.tap(() => Effect.sync(() => void launches.push({ over: admission?.over }))),
                Effect.andThen(admitted(admission)),
                Effect.andThen(
                  options.launchEntered === undefined
                    ? Effect.void
                    : Deferred.succeed(options.launchEntered, undefined),
                ),
                Effect.andThen(
                  options.launchGate === undefined
                    ? Effect.void
                    : Deferred.await(options.launchGate),
                ),
                Effect.andThen(
                  options.launchFailure === undefined
                    ? Effect.succeed(provisioned(author))
                    : Effect.fail(options.launchFailure),
                ),
              ),
            launch: (sessionId, argv, admission) =>
              note(`engine.launch:${sessionId}:${argv.join(" ")}`).pipe(
                Effect.tap(() => Effect.sync(() => void launches.push({ over: admission?.over }))),
                Effect.andThen(admitted(admission)),
                Effect.andThen(
                  options.launchFailure === undefined
                    ? Effect.succeed(provisioned("alice"))
                    : Effect.fail(options.launchFailure),
                ),
              ),
            detach: (effect) =>
              effect.pipe(
                Effect.onExit(() =>
                  options.launchFinished === undefined
                    ? Effect.void
                    : Deferred.succeed(options.launchFinished, undefined),
                ),
                Effect.forkDetach,
                Effect.tap((fiber) =>
                  Effect.sync(() => {
                    fibers.push(fiber);
                  }),
                ),
              ),
          }),
          Layer.mock(SessionCreateActions, {
            provision: (input) =>
              Effect.sync(() => void provisions.push(input)).pipe(
                Effect.andThen(
                  note(
                    `engine.provision:${input.projectId}:${input.ownerUserId}:${input.origin}${input.autoLand === null || input.autoLand === undefined ? "" : `:land=${input.autoLand}`}${input.harnessLayout === undefined ? "" : `:layout=${input.harnessLayout}`}`,
                  ).pipe(
                    Effect.andThen(
                      options.provisionFailure === undefined
                        ? Effect.succeed(
                            new Session({
                              ...provisioned(
                                input.ownerUserId,
                                options.origin ?? "mend",
                                options.sessionAutoLand ?? input.autoLand ?? null,
                              ),
                              label: input.label,
                              purpose: input.purpose ?? null,
                            }),
                          )
                        : Effect.fail(options.provisionFailure),
                    ),
                  ),
                ),
              ),
          }),
        ),
        Layer.mergeAll(
          Layer.mock(PreviewsRepo, {
            projectPreview: () =>
              Effect.succeed(
                options.fixedPreview === true
                  ? {
                      targetMode: "default",
                      preview: {
                        id: PreviewId.make("fixed"),
                        scope: "project",
                        state: "unassigned",
                        projectId: PROJECT,
                        worktreeId: null,
                        label: PreviewLabel.make("aaaaaaaaaaaaaaaaaaaaaaaaaa"),
                        serviceName: "web",
                      },
                    }
                  : null,
              ),
          }),
          Layer.mock(PreviewTailnetPortsRepo, {
            tailnetPorts: () => Effect.succeed(new Map([[PreviewId.make("fixed"), 20001]])),
          }),
        ),
        Layer.succeed(PreviewSetupConfig, { setup: options.previewSetup ?? { _tag: "Off" } }),
        // No removal is under way in this world.
        Layer.mock(RemovalFencesRepo, { admitsStart: () => Effect.succeed(true) }),
        Layer.mock(HarnessModelsRepo, {
          forHarness: (harness) =>
            note(`harnessModels.forHarness:${harness}`).pipe(Effect.as(catalogFor(harness))),
        }),
        Layer.mock(ProjectsRepo, {
          byId: () =>
            Effect.succeed(
              new Project({ ...project, autoLand: options.projectAutoLand ?? "inherit" }),
            ),
        }),
        Layer.mock(SettingsRepo, {
          forPerson: () =>
            Effect.succeed(
              new MendSettings({
                ...defaultSettings,
                autoLand: options.settingsAutoLand ?? defaultSettings.autoLand,
              }),
            ),
        }),
        Layer.mergeAll(
          Layer.mock(ConversationTurnsRepo, {
            listTurns: (sessionId) =>
              note(`conversations.listTurns:${sessionId}`).pipe(
                Effect.as(Array.from({ length: options.turns ?? 0 }, () => earlierTurn)),
              ),
          }),
          Layer.mock(ConversationAdmissionsRepo, {
            endWaitingTurns: (sessionId, end) =>
              note(`conversations.endWaitingTurns:${sessionId}:${end.status}`).pipe(Effect.as(0)),
          }),
        ),
        Layer.mock(JobRunner, {
          enqueue: (job) =>
            note(`jobs.enqueue:${job.name}:${job.startAfterSeconds}`).pipe(
              Effect.as({ _tag: "Queued", id: "job" }),
            ),
        }),
      ),
    ),
  );
  return {
    effects,
    provisions,
    layer,
    budgets,
    settlements,
    fibers,
    launches,
    current: () => current,
    cleanup: Effect.forEach(fibers, Fiber.interrupt, { discard: true }),
  };
};

const startAs = (world: ReturnType<typeof startWorld>, userId: string, input: StartSessionInput) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const start = yield* SessionStart;
      return yield* start.startAs({ userId, credential: null }, input);
    }).pipe(Effect.provide(world.layer), Effect.result),
  );

describe("SessionStart.startAs", () => {
  it("authorizes, checks the budget, provisions for the user, names, then launches with the prompt", async () => {
    const world = startWorld();
    const result = await startAs(
      world,
      "alice",
      request({ mode: "protocol", prompt: " fix the flaky test " }),
    );

    expect(result._tag).toBe("Success");
    expect(world.effects).toEqual([
      `access.projectAs:alice:${PROJECT}`,
      "sessions.listUnsettledForOwner:alice",
      `sessions.countUnsettledForOrganization:${ACME}`,
      `engine.provision:${PROJECT}:alice:slack`,
      // The catalog is read for the model; Claude's names no default, so none is sent and Claude
      // Code's own decides. The engine records the launch once it is admitted.
      "harnessModels.forHarness:claude",
      `engine.launchProtocol:${SESSION}:alice:-:-: fix the flaky test `,
      // A composed start knows its first prompt: the namer is queued as the launch is admitted,
      // before it provisions.
      "jobs.enqueue:name-session:0",
    ]);
    expect(world.effects.some((entry) => entry.startsWith("sessions.setLaunchOptions"))).toBe(
      false,
    );
  });

  it("passes the model a launch names, with its effort clamped to what that model takes", async () => {
    const world = startWorld();
    const result = await startAs(
      world,
      "alice",
      request({ mode: "protocol", prompt: "hello", model: "sonnet", effort: "ultra" }),
    );

    expect(result._tag).toBe("Success");
    expect(launched(world)).toEqual([`engine.launchProtocol:${SESSION}:alice:sonnet:max:hello`]);
  });

  it("relaunches a session on the model it was started with when the request names none", async () => {
    // A Slack follow-up on a settled session sends only the prompt (slack-runner.ts).
    const world = startWorld();
    const session = provisioned("alice", "mend", null, { model: "sonnet", effort: "high" });
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const start = yield* SessionStart;
        return yield* start.launchAs(
          "alice",
          session,
          new LaunchRequest({ mode: "protocol", prompt: "and the other test" }),
        );
      }).pipe(Effect.provide(world.layer), Effect.result),
    );

    expect(result._tag).toBe("Success");
    expect(launched(world)).toEqual([
      `engine.launchProtocol:${SESSION}:alice:sonnet:high:and the other test`,
    ]);
  });

  it("names no Claude model nobody chose in a PTY launch's argv, and records the launch once admitted", async () => {
    // Claude Code's own default decides, as for a `claude` run by hand (2026-10-12).
    const world = startWorld();
    const result = await startAs(world, "alice", request({ effort: "high" }));

    expect(result._tag).toBe("Success");
    expect(world.effects).toContain(`engine.launch:${SESSION}:claude --effort high`);
    expect(world.effects).toContain(`sessions.setLaunchOptions:${SESSION}:null:high`);
  });

  it("sends opencode no model nobody chose, so the person's own opencode config decides", async () => {
    // The catalog lists opencode's models, none the default: `--model` from Mend would beat a
    // model named in the project's or the user's opencode config.
    const launch = async (launchRequest: LaunchRequest) => {
      const world = startWorld();
      const session = new Session({ ...provisioned("alice"), harness: "opencode" });
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const start = yield* SessionStart;
          return yield* start.launchAs("alice", session, launchRequest);
        }).pipe(Effect.provide(world.layer), Effect.result),
      );
      expect(result._tag).toBe("Success");
      return world;
    };
    const bare = await launch(new LaunchRequest({ prompt: "fix the test" }));
    expect(bare.effects).toContain(`engine.launch:${SESSION}:opencode --prompt fix the test`);
    expect(bare.effects).toContain(`sessions.setLaunchOptions:${SESSION}:null:null`);
    const chosen = await launch(new LaunchRequest({ model: "openai/gpt-6-astra" }));
    expect(chosen.effects).toContain(
      `engine.launch:${SESSION}:opencode --model openai/gpt-6-astra`,
    );
  });

  it("records nothing when the account's launch slots refuse the launch", async () => {
    const gate = Effect.runSync(Deferred.make<void>());
    const entered = Effect.runSync(Deferred.make<void>());
    const world = startWorld({
      limits: { accountLaunchesInFlight: 1 },
      launchGate: gate,
      launchEntered: entered,
    });
    await Effect.runPromise(
      Effect.gen(function* () {
        const start = yield* SessionStart;
        const first = yield* Effect.forkChild(
          start.startAs(
            { userId: "alice", credential: null },
            request({ mode: "protocol", prompt: "first" }),
          ),
        );
        yield* Deferred.await(entered);
        yield* start
          .startAs({ userId: "alice", credential: null }, request({ effort: "high" }))
          .pipe(Effect.result);
        yield* Deferred.succeed(gate, undefined);
        yield* Fiber.join(first);
      }).pipe(
        Effect.provide(world.layer),
        Effect.ensuring(world.cleanup),
        Effect.timeout("3 seconds"),
      ),
    );
    expect(world.effects.some((entry) => entry.startsWith("sessions.setLaunchOptions"))).toBe(
      false,
    );
    expect(world.effects.some((entry) => entry.startsWith("engine.launch:"))).toBe(false);
  });

  it("resolves nothing for a verbatim argv, and records that: the command names its own model", async () => {
    const world = startWorld();
    const result = await startAs(world, "alice", request({ argv: ["claude", "--model", "opus"] }));

    expect(result._tag).toBe("Success");
    expect(world.effects.some((entry) => entry.startsWith("harnessModels."))).toBe(false);
    expect(world.effects).toContain(`sessions.setLaunchOptions:${SESSION}:null:null`);
    expect(world.effects).toContain(`engine.launch:${SESSION}:claude --model opus`);
  });

  it("answers NotFound for a project the user cannot see, and does nothing else", async () => {
    const world = startWorld();
    const result = await startAs(world, "bob", request({ mode: "protocol", prompt: "hello" }));

    expect(result._tag === "Failure" ? result.failure : null).toMatchObject({
      _tag: "NotFound",
      id: PROJECT,
    });
    expect(world.effects).toEqual([`access.projectAs:bob:${PROJECT}`]);

    const hidden = await startAs(world, "alice", {
      ...request({ mode: "protocol" }),
      projectId: HIDDEN,
    });
    expect(hidden._tag === "Failure" ? hidden.failure : null).toMatchObject({ id: HIDDEN });
  });

  it("refuses at the account's session ceiling before a worktree exists", async () => {
    const world = startWorld({ limits: { accountLiveSessions: 1 }, live: 1 });
    const result = await startAs(world, "alice", request({ mode: "protocol", prompt: "hello" }));

    expect(result._tag === "Failure" ? result.failure : null).toMatchObject({
      _tag: "BudgetExceeded",
      budget: "accountLiveSessions",
    });
    expect(world.effects).toEqual([
      `access.projectAs:alice:${PROJECT}`,
      "sessions.listUnsettledForOwner:alice",
    ]);
  });

  it("refuses a launch while the account's launch slots are held, after provisioning", async () => {
    const gate = Effect.runSync(Deferred.make<void>());
    const entered = Effect.runSync(Deferred.make<void>());
    const world = startWorld({
      limits: { accountLaunchesInFlight: 1 },
      launchGate: gate,
      launchEntered: entered,
    });
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const start = yield* SessionStart;
        const first = yield* Effect.forkChild(
          start.startAs(
            { userId: "alice", credential: null },
            request({ mode: "protocol", prompt: "first" }),
          ),
        );
        // Wait until the first launch holds its slot.
        yield* Deferred.await(entered);
        const second = yield* start
          .startAs(
            { userId: "alice", credential: null },
            request({ mode: "protocol", prompt: "second" }),
          )
          .pipe(Effect.result);
        yield* Deferred.succeed(gate, undefined);
        yield* Fiber.join(first);
        return second;
      }).pipe(
        Effect.provide(world.layer),
        Effect.ensuring(world.cleanup),
        Effect.timeout("3 seconds"),
      ),
    );

    expect(result._tag === "Failure" ? result.failure : null).toMatchObject({
      _tag: "BudgetExceeded",
      budget: "accountLaunchesInFlight",
    });
    expect(world.effects.filter((entry) => entry.startsWith("engine.launchProtocol"))).toEqual([
      `engine.launchProtocol:${SESSION}:alice:-:-:first`,
    ]);
  });

  it("answers a launch that outlasts the answer window with the session as it stands, and the launch goes on holding its slot", async () => {
    // Alpha 2026-09-30: a launch held its request for the whole ~8 min image build and the CLI
    // gave up at ~5 min with a false `cannot reach the Mend server`.
    const gate = Effect.runSync(Deferred.make<void>());
    const entered = Effect.runSync(Deferred.make<void>());
    const world = startWorld({
      limits: { accountLaunchesInFlight: 1 },
      launchGate: gate,
      launchEntered: entered,
    });
    const answers = await Effect.runPromise(
      Effect.gen(function* () {
        const start = yield* SessionStart;
        const session = provisioned("alice");
        const answering = yield* Effect.forkChild(
          start.launchAs(
            "alice",
            session,
            new LaunchRequest({ mode: "protocol", prompt: "first" }),
            { within: Duration.millis(20) },
          ),
        );
        yield* Deferred.await(entered);
        yield* TestClock.adjust(20);
        const first = yield* Fiber.join(answering);
        // The first launch still holds the account's one slot after its caller was answered.
        const second = yield* start
          .launchAs("alice", session, new LaunchRequest({ mode: "protocol", prompt: "second" }), {
            within: Duration.millis(20),
          })
          .pipe(Effect.result);
        yield* Deferred.succeed(gate, undefined);
        // Once the first launch has ended, its slot is free again.
        const running = world.fibers[0];
        if (running === undefined)
          return yield* Effect.die("launch fixture did not record its owned fiber");
        yield* Fiber.join(running);
        const third = yield* start
          .launchAs("alice", session, new LaunchRequest({ mode: "protocol", prompt: "third" }), {
            within: Duration.seconds(5),
          })
          .pipe(Effect.result);
        return { first, second, third };
      }).pipe(
        Effect.provide(world.layer),
        Effect.ensuring(world.cleanup),
        Effect.provide(TestClock.layer()),
        Effect.timeout("3 seconds"),
      ),
    );

    expect(answers.first.status).toBe("starting");
    expect(answers.first.summary).toBe("booting");
    expect(answers.second._tag === "Failure" ? answers.second.failure : null).toMatchObject({
      _tag: "BudgetExceeded",
      budget: "accountLaunchesInFlight",
    });
    expect(answers.third._tag).toBe("Success");
    expect(launched(world)).toEqual([
      `engine.launchProtocol:${SESSION}:alice:-:-:first`,
      `engine.launchProtocol:${SESSION}:alice:-:-:third`,
    ]);
  });

  it("queues the delayed namer after a bare PTY launch", async () => {
    const world = startWorld();
    const result = await startAs(world, "alice", request({}));

    expect(result._tag).toBe("Success");
    expect(
      world.effects.filter((entry) => entry.startsWith("engine.") || entry.startsWith("jobs.")),
    ).toEqual([
      `engine.provision:${PROJECT}:alice:slack`,
      `engine.launch:${SESSION}:claude`,
      "jobs.enqueue:name-session:45",
    ]);
  });

  it("refuses argv on a protocol launch before launching anything", async () => {
    const world = startWorld();
    const result = await startAs(world, "alice", request({ mode: "protocol", argv: ["claude"] }));

    expect(result._tag === "Failure" ? result.failure : null).toMatchObject({
      _tag: "StoreFailure",
    });
    expect(world.effects.some((entry) => entry.startsWith("engine.launch"))).toBe(false);
  });
});

const launched = (world: ReturnType<typeof startWorld>) =>
  world.effects.filter((entry) => entry.startsWith("engine.launchProtocol"));

describe("the prompt guard (docs/adr/0007, Questions do not open pull requests)", () => {
  const guarded = `engine.launchProtocol:${SESSION}:alice:-:-:fix the flaky test\n\n${LANDING_GUARD}`;
  const plain = `engine.launchProtocol:${SESSION}:alice:-:-:fix the flaky test`;

  it("tells a Slack request's agent that Mend publishes, after the request", async () => {
    const world = startWorld({ origin: "slack" });
    const result = await startAs(
      world,
      "alice",
      request({ mode: "protocol", prompt: "fix the flaky test" }),
    );

    expect(result._tag).toBe("Success");
    expect(launched(world)).toEqual([guarded]);
    expect(LANDING_GUARD).toContain("If the request is a question, answer it and change no files.");
    expect(LANDING_GUARD).toContain("Never push and never open a pull request yourself.");
    expect(LANDING_GUARD).toContain("run `mend land`");
    expect(LANDING_GUARD).toContain("Committing is fine.");
  });

  it("tells a web session's agent only while it lands by itself", async () => {
    const off = startWorld();
    await startAs(off, "alice", request({ mode: "protocol", prompt: "fix the flaky test" }));
    expect(launched(off)).toEqual([plain]);
    // Nothing is read about turns when the guard cannot apply.
    expect(off.effects.some((entry) => entry.startsWith("conversations."))).toBe(false);

    const projectOn = startWorld({ projectAutoLand: "on" });
    await startAs(projectOn, "alice", request({ mode: "protocol", prompt: "fix the flaky test" }));
    expect(launched(projectOn)).toEqual([guarded]);

    const settings = startWorld({ settingsAutoLand: true });
    await startAs(settings, "alice", request({ mode: "protocol", prompt: "fix the flaky test" }));
    expect(launched(settings)).toEqual([guarded]);

    const override = startWorld({ settingsAutoLand: true, sessionAutoLand: false });
    await startAs(override, "alice", request({ mode: "protocol", prompt: "fix the flaky test" }));
    expect(launched(override)).toEqual([plain]);

    const projectOff = startWorld({ projectAutoLand: "off", sessionAutoLand: true });
    await startAs(projectOff, "alice", request({ mode: "protocol", prompt: "fix the flaky test" }));
    expect(launched(projectOff)).toEqual([plain]);
  });

  it("guards only the opening turn: a resumed conversation heard it already", async () => {
    const world = startWorld({ origin: "slack", turns: 1 });
    await startAs(world, "alice", request({ mode: "protocol", prompt: "fix the flaky test" }));
    expect(launched(world)).toEqual([plain]);
  });

  it("passes the session's own override to provisioning", async () => {
    const world = startWorld();
    await startAs(world, "alice", {
      ...request({ mode: "protocol", prompt: "fix the flaky test" }),
      session: {
        harness: "claude",
        label: null,
        name: null,
        base: null,
        origin: "mend",
        autoLand: true,
      },
    });
    expect(world.effects).toContain(`engine.provision:${PROJECT}:alice:mend:land=true`);
  });
});

describe("SessionStart.createAs when the store refuses the worktree", () => {
  const createAs = (failure: GitError) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const start = yield* SessionStart;
        return yield* start.createAs({ userId: "alice", credential: null }, PROJECT, {
          harness: "claude",
          label: null,
          name: null,
          base: "fix/login",
          origin: "mend",
        });
      }).pipe(Effect.provide(startWorld({ provisionFailure: failure }).layer), Effect.result),
    );

  it("names the base it does not know, so a client may start from another", async () => {
    const result = await createAs(
      new GitError({
        args: ["rev-parse", "fix/login^{commit}"],
        cwd: "/store",
        exitCode: 128,
        stderr: 'base "fix/login" is not a branch, tag, or commit this project\'s store knows',
        unknownBase: "fix/login",
      }),
    );
    expect(result._tag === "Failure" ? result.failure : null).toEqual(
      new StoreFailure({
        message: 'base "fix/login" is not a branch, tag, or commit this project\'s store knows',
        unknownBase: "fix/login",
      }),
    );
  });

  it("names no base for any other failure, which keeps its own reason", async () => {
    const result = await createAs(
      new GitError({
        args: ["worktree", "add"],
        cwd: "/store",
        exitCode: 128,
        stderr: "fatal: could not create work tree dir: No space left on device",
      }),
    );
    const failure = result._tag === "Failure" ? result.failure : null;
    expect(failure).toEqual(
      new StoreFailure({
        message: "fatal: could not create work tree dir: No space left on device",
      }),
    );
    expect(failure !== null && "unknownBase" in failure).toBe(false);
  });
});

describe("SessionStart.createAs harnessLayout (docs/adr/0016, decision 14)", () => {
  const createAs = (world: ReturnType<typeof startWorld>) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const start = yield* SessionStart;
        return yield* start.createAs({ userId: "alice", credential: null }, PROJECT, {
          harness: "claude",
          label: null,
          name: null,
          base: null,
          origin: "mend",
          harnessLayout: "person",
        });
      }).pipe(Effect.provide(world.layer), Effect.result),
    );

  it("is refused for anyone but the instance operator, before anything is made", async () => {
    const world = startWorld();
    const result = await createAs(world);
    expect(result._tag).toBe("Failure");
    if (result._tag === "Failure") expect(result.failure._tag).toBe("HarnessLayoutRefused");
    expect(world.effects.some((effect) => effect.startsWith("engine.provision"))).toBe(false);
  });

  it("reaches the engine for the operator, which applies it to a worktree it makes", async () => {
    const world = startWorld({ operator: true });
    const result = await createAs(world);
    expect(result._tag).toBe("Success");
    expect(world.effects).toContain(`engine.provision:${PROJECT}:alice:mend:layout=person`);
  });
});

const unlaunched = () =>
  new Session({
    ...provisioned("alice"),
    status: "starting",
    summary: "waiting for launch",
    sealantWorkspaceId: null,
    sealantRunId: null,
    sealantSessionId: null,
    startedAt: null,
    settledAt: null,
  });
const setupFailure = () =>
  new SessionLaunchSetupError({
    sessionId: SESSION,
    command: "owned fixture setup",
    message: "fixture setup refused",
  });
const launchInput = () => new LaunchRequest({ mode: "protocol", prompt: "" });
const expectLaunchFailure = (result: Awaited<ReturnType<typeof startAs>>) => {
  expect(result._tag === "Failure" ? result.failure : null).toMatchObject({
    _tag: "StoreFailure",
    message: "fixture setup refused",
  });
};

describe("API-owned pre-workspace launch failure settlement", () => {
  it("settles an unanswered launch failure and releases the real account slot", async () => {
    const row = unlaunched();
    const world = startWorld({
      initial: row,
      limits: { accountLaunchesInFlight: 1 },
      launchFailure: setupFailure(),
    });
    await Effect.runPromise(
      Effect.gen(function* () {
        const start = yield* SessionStart;
        const result = yield* start.launchAs("alice", row, launchInput()).pipe(Effect.result);
        expectLaunchFailure(result);
        expect(world.settlements).toEqual([
          [SESSION, "failed", "launch failed: fixture setup refused"],
        ]);
        expect(world.current()).toEqual(
          new Session({
            ...row,
            status: "failed",
            summary: "launch failed: fixture setup refused",
            settledAt: new Date("2026-09-24T10:00:00.000Z"),
          }),
        );
        expect(yield* world.budgets.withLaunchSlot("alice", Effect.succeed("reused"))).toBe(
          "reused",
        );
      }).pipe(Effect.provide(world.layer), Effect.ensuring(world.cleanup)),
    );
  });

  it("settles a late failure after the bounded answer and then releases its still-held slot", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const finished = yield* Deferred.make<void>();
        const row = unlaunched();
        const world = startWorld({
          initial: row,
          limits: { accountLaunchesInFlight: 1 },
          launchEntered: entered,
          launchGate: release,
          launchFinished: finished,
          launchFailure: setupFailure(),
        });
        return yield* Effect.gen(function* () {
          const start = yield* SessionStart;
          const caller = yield* start
            .launchAs("alice", row, launchInput(), { within: Duration.seconds(10) })
            .pipe(Effect.forkChild);
          yield* Deferred.await(entered);
          yield* TestClock.adjust("10 seconds");
          expect(yield* Fiber.join(caller)).toEqual(row);
          expect(world.settlements).toEqual([]);
          expect(world.current()).toEqual(row);
          expect(
            yield* world.budgets.withLaunchSlot("alice", Effect.succeed("unexpected free slot")),
          ).toBeNull();
          yield* Deferred.succeed(release, undefined);
          // The engine's returned detached fiber completes after settlement and the slot finalizer.
          yield* Deferred.await(finished);
          const detached = world.fibers[0];
          if (detached === undefined) throw new Error("Missing detached launch fiber");
          const late = yield* Fiber.join(detached).pipe(Effect.result);
          expect(late._tag === "Failure" ? late.failure : null).toMatchObject({
            _tag: "StoreFailure",
            message: "fixture setup refused",
          });
          expect(world.settlements).toEqual([
            [SESSION, "failed", "launch failed: fixture setup refused"],
          ]);
          expect(world.current()).toEqual(
            new Session({
              ...row,
              status: "failed",
              summary: "launch failed: fixture setup refused",
              settledAt: new Date("2026-09-24T10:00:00.000Z"),
            }),
          );
          expect(yield* world.budgets.withLaunchSlot("alice", Effect.succeed("reused"))).toBe(
            "reused",
          );
        }).pipe(Effect.provide(world.layer), Effect.ensuring(world.cleanup));
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
    );
  });

  it.each([
    {
      name: "accepted workspace",
      row: new Session({
        ...unlaunched(),
        sealantWorkspaceId: SealantWorkspaceId.make("workspace-existing"),
      }),
      intent: null,
    },
    {
      name: "accepted run",
      row: new Session({ ...unlaunched(), sealantRunId: SealantRunId.make("run-existing") }),
      intent: null,
    },
    { name: "executor create intent", row: unlaunched(), intent: "create-in-flight" },
    {
      name: "prior settlement",
      row: new Session({
        ...unlaunched(),
        settledAt: new Date("2026-09-23T10:00:00.000Z"),
        summary: "earlier result",
      }),
      intent: null,
    },
    {
      name: "running status",
      row: new Session({ ...unlaunched(), status: "running", summary: "engine is running" }),
      intent: null,
    },
    { name: "deleted row", row: null, intent: null },
  ])("does not overwrite $name on setup failure", async ({ row, intent }) => {
    const world = startWorld({
      initial: row,
      executorCreate: intent,
      limits: { accountLaunchesInFlight: 1 },
      launchFailure: setupFailure(),
    });
    await Effect.runPromise(
      Effect.gen(function* () {
        const start = yield* SessionStart;
        expectLaunchFailure(
          yield* start.launchAs("alice", row ?? unlaunched(), launchInput()).pipe(Effect.result),
        );
        expect(world.current()).toEqual(row);
        expect(world.settlements).toEqual([]);
        expect(yield* world.budgets.withLaunchSlot("alice", Effect.succeed("reused"))).toBe(
          "reused",
        );
      }).pipe(Effect.provide(world.layer), Effect.ensuring(world.cleanup)),
    );
  });
});

/** Alice's one launch slot, held by another start until `release`. */
const holdTheSlot = (world: ReturnType<typeof startWorld>, release: Deferred.Deferred<void>) =>
  world.budgets.withLaunchSlot("alice", Deferred.await(release)).pipe(Effect.forkChild);

describe("a start that finds no launch slot", () => {
  it("settles the session it would have started in the budget's words, never leaving it Starting", async () => {
    const row = unlaunched();
    const world = startWorld({ initial: row, limits: { accountLaunchesInFlight: 1 } });
    await Effect.runPromise(
      Effect.gen(function* () {
        const release = yield* Deferred.make<void>();
        yield* holdTheSlot(world, release);
        const start = yield* SessionStart;
        const result = yield* start.launchAs("alice", row, launchInput()).pipe(Effect.result);
        expect(result._tag === "Failure" ? result.failure : null).toMatchObject({
          _tag: "BudgetExceeded",
          budget: "accountLaunchesInFlight",
        });
        expect(world.settlements).toEqual([
          [SESSION, "failed", `launch failed: ${budgetMessage("accountLaunchesInFlight", 1)}`],
        ]);
        expect(world.current()?.status).toBe("failed");
        yield* Deferred.succeed(release, undefined);
      }).pipe(Effect.scoped, Effect.provide(world.layer), Effect.ensuring(world.cleanup)),
    );
  });

  it("waits for a slot when it may, and launches once one is given back", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>();
        const row = unlaunched();
        const world = startWorld({
          initial: row,
          limits: { accountLaunchesInFlight: 1 },
          launchEntered: entered,
        });
        return yield* Effect.gen(function* () {
          const release = yield* Deferred.make<void>();
          const holder = yield* holdTheSlot(world, release);
          const start = yield* SessionStart;
          // A queued start: answered at once, its launch waiting for the slot.
          const answered = yield* start.launchAs("alice", row, launchInput(), {
            within: Duration.zero,
            slot: "when-free",
          });
          expect(answered).toEqual(row);
          yield* Effect.yieldNow;
          expect(yield* Deferred.isDone(entered)).toBe(false);
          expect(world.settlements).toEqual([]);
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(holder);
          yield* Deferred.await(entered);
          expect(world.settlements).toEqual([]);
        }).pipe(Effect.provide(world.layer), Effect.ensuring(world.cleanup));
      }).pipe(Effect.scoped),
    );
  });
});

/** One `launchAs` as `alice`, of the provisioned row unless a test brings its own. */
const launchWith = async (
  input: LaunchRequest,
  world = startWorld(),
  row = provisioned("alice"),
) => {
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const start = yield* SessionStart;
      return yield* start.launchAs("alice", row, input);
    }).pipe(Effect.provide(world.layer), Effect.ensuring(world.cleanup), Effect.result),
  );
  return { result, world };
};

describe("what a launch may launch over (SLNT-167)", () => {
  const settledAt = new Date("2026-10-19T08:00:00.123Z");
  it.each([
    { name: "neither field", fields: {}, over: { _tag: "NoLiveAgent" } },
    { name: "restart", fields: { restart: true }, over: { _tag: "Restart" } },
    { name: "restart false", fields: { restart: false }, over: { _tag: "NoLiveAgent" } },
    {
      name: "the attempt seen",
      fields: { expected: { settledAt } },
      over: { _tag: "Expected", settledAt },
    },
    {
      name: "a never-settled attempt seen",
      fields: { expected: { settledAt: null } },
      over: { _tag: "Expected", settledAt: null },
    },
    {
      name: "both, the attempt seen winning",
      fields: { expected: { settledAt }, restart: true },
      over: { _tag: "Expected", settledAt },
    },
  ])("parses $name, for a PTY launch and a protocol one", async ({ fields, over }) => {
    const pty = await launchWith(new LaunchRequest({ ...fields }));
    const protocol = await launchWith(new LaunchRequest({ ...fields, mode: "protocol" }));
    expect(pty.result._tag).toBe("Success");
    expect(protocol.result._tag).toBe("Success");
    expect(pty.world.launches.map((launch) => launch.over)).toEqual([over]);
    expect(protocol.world.launches.map((launch) => launch.over)).toEqual([over]);
  });

  it.each([
    {
      engine: new SessionMovedOnError({
        sessionId: SESSION,
        status: "running",
        settledAt: null,
        message: "an agent already ran in this session · it reads running · nothing launched again",
        reason: "agentRan",
      }),
      contract: "SessionMovedOn",
      typed: { reason: "agentRan" },
    },
    {
      engine: new SessionAgentLiveError({
        sessionId: SESSION,
        status: "starting",
        settledAt,
        message: "starting · a launch of this session is already under way · nothing new started",
      }),
      contract: "SessionAgentLive",
      typed: {},
    },
  ])(
    "answers the engine's $engine._tag as $contract, and settles, records and names nothing",
    async ({ engine, contract, typed }) => {
      for (const mode of [undefined, "protocol"] as const) {
        const row = unlaunched();
        const world = startWorld({ initial: row, launchFailure: engine });
        const { result } = await launchWith(
          new LaunchRequest({
            ...(mode === undefined ? {} : { mode }),
            prompt: "rename the module",
            expected: { settledAt },
          }),
          world,
          row,
        );
        expect(result._tag === "Failure" ? result.failure : null).toEqual(
          expect.objectContaining({
            _tag: contract,
            sessionId: SESSION,
            status: engine.status,
            settledAt: engine.settledAt,
            message: engine.message,
            ...typed,
          }),
        );
        expect(world.settlements).toEqual([]);
        expect(world.current()).toEqual(row);
        expect(world.effects.some((entry) => entry.startsWith("sessions.setLaunchOptions"))).toBe(
          false,
        );
        expect(world.effects.some((entry) => entry.startsWith("jobs.enqueue:name-session"))).toBe(
          false,
        );
      }
    },
  );

  it("names an admitted launch from its prompt, PTY and protocol alike", async () => {
    for (const mode of [undefined, "protocol"] as const) {
      const row = unlaunched();
      const { result, world } = await launchWith(
        new LaunchRequest({
          ...(mode === undefined ? {} : { mode }),
          prompt: "rename the module",
          expected: { settledAt },
        }),
        startWorld({ initial: row }),
        row,
      );
      expect(result._tag).toBe("Success");
      expect(
        world.effects.filter((entry) => entry.startsWith("jobs.enqueue:name-session")),
      ).toEqual(["jobs.enqueue:name-session:0"]);
    }
  });
});

describe("setup sessions", () => {
  const setupRequest = (
    launch: ConstructorParameters<typeof LaunchRequest>[0],
    label: string | null = null,
  ): StartSessionInput => ({
    projectId: PROJECT,
    session: {
      harness: "claude",
      label,
      name: null,
      base: null,
      origin: "mend",
      purpose: "setup",
      autoLand: true,
    },
    launch: new LaunchRequest(launch),
  });

  for (const mode of ["pty", "protocol"] as const) {
    for (const note of [undefined, "Study the billing flow first."]) {
      it(`composes Mend's first message in ${mode} with ${note === undefined ? "no note" : "the person's note"}`, async () => {
        const world = startWorld({ projectAutoLand: "on", settingsAutoLand: true });
        const result = await startAs(
          world,
          "alice",
          setupRequest({ mode, ...(note === undefined ? {} : { prompt: note }) }),
        );
        expect(result._tag).toBe("Success");
        expect(world.provisions).toMatchObject([
          {
            purpose: "setup",
            autoLand: false,
            label: "Set up this project",
            name: null,
            start: { kind: "base", base: null },
            ownerUserId: "alice",
          },
        ]);
        const prompt =
          SETUP_SESSION_PROMPT +
          (note === undefined ? "" : `\n\n## The person's own note\n\n${note}`);
        const launch = world.effects.find((entry) =>
          entry.startsWith(mode === "protocol" ? "engine.launchProtocol:" : "engine.launch:"),
        );
        expect(launch).toBe(
          mode === "protocol"
            ? `engine.launchProtocol:${SESSION}:alice:-:-:${prompt}`
            : `engine.launch:${SESSION}:claude ${prompt}`,
        );
        expect(world.effects.some((entry) => entry.startsWith("jobs.enqueue:"))).toBe(false);
      });
    }
  }

  it("supplies the project's actual reserved origin to auth registration instructions without starting its target", async () => {
    const world = startWorld({
      fixedPreview: true,
      previewSetup: {
        _tag: "On",
        routing: { mode: "tailnet-https", hostname: "mend.tail.ts.net", ports: [20001] },
        gateway: { bind: "127.0.0.1", port: 443, ...PREVIEW_GATEWAY_DEFAULTS },
      },
    });
    await startAs(world, "alice", setupRequest({ mode: "protocol" }));
    const launch = world.effects.find((entry) => entry.startsWith("engine.launchProtocol:"));
    expect(launch).toContain("https://mend.tail.ts.net:20001");
    expect(launch).toContain("fixed preview origin reported by Mend");
    expect(launch).toContain("explicitly selected target");
    expect(launch).toContain("Do not switch or start");
  });

  it("keeps a person's own label", async () => {
    const world = startWorld();
    await startAs(world, "alice", setupRequest({ mode: "protocol" }, "Study billing"));
    expect(world.provisions[0]?.label).toBe("Study billing");
  });

  it("refuses a named worktree before provisioning", async () => {
    const world = startWorld();
    const input = setupRequest({ mode: "protocol" });
    const result = await startAs(world, "alice", {
      ...input,
      session: { ...input.session, name: "existing" },
    });
    expect(result._tag === "Failure" && result.failure).toEqual(
      new StoreFailure({
        message: "A setup session needs a new anonymous worktree; start it without a name.",
      }),
    );
    expect(world.provisions).toEqual([]);
  });

  it("refuses argv that would bypass the setup message", async () => {
    const world = startWorld();
    const result = await startAs(
      world,
      "alice",
      setupRequest({ argv: ["claude", "something else"] }),
    );
    expect(result._tag === "Failure" && result.failure._tag).toBe("StoreFailure");
    expect(world.effects.some((entry) => entry.startsWith("engine.launch:"))).toBe(false);
  });

  it("leaves subsequent conversation messages as the person's own", async () => {
    const world = startWorld({ turns: 1, projectAutoLand: "on" });
    await startAs(
      world,
      "alice",
      setupRequest({ mode: "protocol", prompt: "Explain the auth plan." }),
    );
    expect(world.effects).toContain(
      `engine.launchProtocol:${SESSION}:alice:-:-:Explain the auth plan.`,
    );
  });

  it("does not repeat the opening message on a terminal relaunch without recorded turns", async () => {
    const world = startWorld();
    const session = new Session({
      ...provisioned("alice"),
      purpose: "setup",
      startedAt: new Date("2026-11-01T00:00:00.000Z"),
    });
    await Effect.runPromise(
      Effect.gen(function* () {
        const start = yield* SessionStart;
        yield* start.launchAs(
          "alice",
          session,
          new LaunchRequest({ argv: ["claude", "--resume"] }),
        );
      }).pipe(Effect.provide(world.layer)),
    );
    expect(world.effects).toContain(`engine.launch:${SESSION}:claude --resume`);
  });

  it("refuses createAs before provisioning a worktree when compute placement fails closed", async () => {
    const world = startWorld({
      placement: Layer.succeed(ComputePlacement, {
        resolveForLaunch: () =>
          Effect.fail(
            new LaunchRefusedError({
              reason: "compute-placement",
              message:
                "No paired computer is connected. Pair one in Settings → Compute (`mend node pair`), or choose Server (cloud) for this session.",
            }),
          ),
        prefersHardware: () => Effect.succeed(true),
      }),
    });
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const start = yield* SessionStart;
        return yield* start.createAs({ userId: "alice", credential: null }, PROJECT, {
          harness: "codex",
          label: null,
          name: null,
          base: null,
          origin: "mend",
        });
      }).pipe(Effect.result, Effect.provide(world.layer)),
    );
    expect(result._tag).toBe("Failure");
    if (result._tag === "Failure") {
      expect(result.failure._tag).toBe("StoreFailure");
      if (result.failure._tag === "StoreFailure") {
        expect(result.failure.message).toContain("No paired computer is connected");
        expect(result.failure.message).toContain("Server (cloud)");
      }
    }
    expect(world.provisions).toHaveLength(0);
  });
});
