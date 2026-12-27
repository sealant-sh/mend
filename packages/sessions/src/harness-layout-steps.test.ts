import {
  HarnessLayoutsRepo,
  LinuxIdentitiesRepo,
  type HarnessLayoutsMemoryState,
  OrganizationMembersRepo,
  SessionChannelTokensRepo,
  StorageUnavailable,
  WRITE_TOKEN_TTL_MS,
  harnessLayoutReposMemory,
  makeHarnessLayoutsMemoryState,
} from "@mend/db";
import { OrganizationId, WorktreeId, defaultWorkspaceImage } from "@mend/domain";
import {
  CONTROL_PLANE_UNREADABLE,
  type HomeLogins,
  type LoginProvider,
  type LoginSkip,
  type PlacedLogins,
  PersonLayoutPlatform,
  SealantPlatformError,
  controlPlaneObstacleOf,
  imageBuildFailure,
  toPlatformError,
  type WorkspaceRef,
} from "@mend/sealant";
import { it as effectIt, TestClock } from "@mend/test-ci/effect-vitest";
import { claudeCode, SealantError, type WorkspaceCredentialsOptions } from "@sealant/sdk";
import {
  ConfigProvider,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Logger,
  Scope,
} from "effect";
import { describe, expect, it } from "vitest";

import {
  HarnessLayoutConfig,
  PREPARE_UNSETTLED_REFUSAL,
  PREPARE_WAIT_SECONDS,
  type PersonHome,
  UNKNOWN_LAUNCH_REFUSAL,
  loginLeftOutWords,
  loginNeedOf,
  loginRefusal,
  type HarnessLayoutSteps,
  makeHarnessLayoutSteps,
  refusedAccountOf,
} from "./harness-layout-steps.ts";
import {
  DOTFILES_BLOCK_REASON,
  NO_NEW_PRIVILEGES_MISSING,
  PASSING_NO_KEPT_MS,
  STANDBY_REASON,
  UNCHECKED_IMAGE_REFUSAL,
  imageLayoutKeyOf,
  personHomeEnsureScript,
} from "./harness-layout.ts";
import { DOTFILES_NOT_TO_ROOT } from "./person-deliveries.ts";
import { makeWriteTokens } from "./write-tokens.ts";

/** These cases are about images whose per-person answer is known or not, not screens. */
const noScreen = { ...defaultWorkspaceImage, screen: false };

/**
 * The per-person steps' own memory (docs/adr/0016): the layout each launch runs, as the session
 * channel reads it on every request, and what prepare's report makes of a person who could not
 * be given their identity.
 */

/** The run an exec answers with; nothing reads it further. */
const execRunId = "run-exec";
const workspace: WorkspaceRef = { id: "workspace-1" };

/** Every credentials call the platform was asked for, and how sealant answers a POST. */
interface CoreCalls {
  /** Every call and step, in order: `post:`, `delete:`, `list`, `mint:`, `revoke:`, `exec:`. */
  readonly calls: Array<string>;
  readonly posts: Array<{
    readonly onBehalfOf: string;
    readonly home: string;
    readonly owner: { readonly uid: number; readonly gid: number } | undefined;
    readonly logins: HomeLogins;
    readonly partial: boolean;
  }>;
  /**
   * sealant's answer to the nth POST (0-based): a failure, the providers a partial POST leaves out
   * (only those it named), or nothing for a write.
   */
  answer: (index: number, logins: HomeLogins) => CoreAnswer;
  /** What sealant answers a write placed in the home, by whose home it is. */
  placed: (onBehalfOf: string) => PlacedLogins;
  homes: ReadonlyArray<{
    home: string;
    onBehalfOf: string;
    providers: ReadonlyArray<LoginProvider>;
    placed?: PlacedLogins;
  }>;
  /** Held open, a DELETE waits on it after saying so in `calls`. */
  deleteGate: Deferred.Deferred<void> | null;
  deleteResult: (home: string) => Effect.Effect<void, SealantPlatformError>;
  /** Held open, a POST waits on it after saying so in `calls`. */
  postGate: Deferred.Deferred<void> | null;
  postStarted: Deferred.Deferred<void> | null;
  imageReports: number;
  /** How often the control plane was asked what it can do. */
  controlPlaneReads: number;
  /** sealant's answers to `sshAsRoot`, in order (`never`: no answer); then yes. */
  sshAnswers: Array<boolean | "never">;
}

type CoreAnswer = SealantPlatformError | ReadonlyArray<LoginSkip> | null;

const coreCalls = (): CoreCalls => ({
  calls: [],
  posts: [],
  answer: () => null,
  placed: () => ({}),
  homes: [],
  deleteGate: null,
  deleteResult: () => Effect.void,
  postGate: null,
  postStarted: null,
  imageReports: 0,
  controlPlaneReads: 0,
  sshAnswers: [],
});

/** sealant's report on an image, as `PersonLayoutPlatform.imageReport` answers. */
interface ImageReport {
  readonly digest: string | null;
  readonly runtime: string | null;
  readonly person: boolean | null;
  readonly missing: ReadonlyArray<string>;
}

const platformOf = (
  core: CoreCalls,
  can: {
    readonly dotfilesUser?: boolean;
    readonly controlPlaneObstacle?: string | null;
    readonly workspaceProcessUser?: "supported" | "unsupported" | "unknown";
    /** sealant's report on the image; a Docker image it can run per person unless a test says. */
    readonly report?: ImageReport;
  } = {},
) =>
  Layer.succeed(PersonLayoutPlatform, {
    dotfilesUser: can.dotfilesUser ?? true,
    sshUser: Effect.succeed(true),
    sshAsOwnerFor: () => Effect.succeed("yes" as const),
    sshAsRoot: () =>
      Effect.suspend(() => {
        core.calls.push("ssh-user:root");
        const answer = core.sshAnswers.shift() ?? true;
        return answer === "never" ? Effect.never : Effect.succeed(answer);
      }),
    workspaceProcessUser: () => Effect.succeed(can.workspaceProcessUser ?? "supported"),
    controlPlaneObstacle: Effect.sync(() => {
      core.controlPlaneReads++;
      return can.controlPlaneObstacle ?? null;
    }),
    withOwnerMap: (options) => options,
    imageReport: () =>
      Effect.sync(() => {
        core.imageReports++;
        return can.report ?? { digest: "sha256:img", runtime: "docker", person: true, missing: [] };
      }),
    loginOf: () => Effect.succeed({ _tag: "active" } as const),
    loginIsKey: () => Effect.succeed(false),
    loginTokenState: () => Effect.succeed(null),
    postCredentials: (_workspace, input) =>
      Effect.suspend(() => {
        const index = core.posts.length;
        core.posts.push({
          onBehalfOf: input.onBehalfOf,
          home: input.home,
          owner: input.owner,
          logins: input.logins,
          partial: input.partial === true,
        });
        core.calls.push(`post:${input.onBehalfOf}:${input.home}`);
        const answer = core.answer(index, input.logins);
        const gate = core.postGate;
        return (
          core.postStarted === null ? Effect.void : Deferred.succeed(core.postStarted, undefined)
        ).pipe(
          Effect.andThen(gate === null ? Effect.void : Deferred.await(gate)),
          Effect.andThen(
            answer instanceof SealantPlatformError
              ? Effect.fail(answer)
              : Effect.succeed({
                  // sealant leaves out only providers the POST named for an account.
                  skipped: (answer ?? []).filter((skip) => input.logins[skip.provider] === true),
                  placed: core.placed(input.onBehalfOf),
                }),
          ),
        );
      }),
    deleteCredentials: (_workspace, input) =>
      Effect.gen(function* () {
        core.calls.push(`delete:${input.home}`);
        if (core.deleteGate !== null) yield* Deferred.await(core.deleteGate);
        yield* core.deleteResult(input.home);
      }),
    sealantUserOf: (accountId) => Effect.succeed(`su-${accountId}`),
    listCredentials: () =>
      Effect.sync(() => {
        core.calls.push("list");
        return core.homes.map((held) => ({ ...held, placed: held.placed ?? {} }));
      }),
    applyDotfiles: () => Effect.succeed({ bootstrap: null }),
  });

const platformLayer = platformOf(coreCalls());

const organizationsLayer = Layer.mock(OrganizationMembersRepo, {
  members: () => Effect.succeed([]),
});

/** The steps over the in-memory repo, counting every launch layout read from the store. */
const stepsWith = (
  flag: "person" | "shared",
  state: HarnessLayoutsMemoryState,
  options: {
    readonly platform?: Layer.Layer<PersonLayoutPlatform>;
    /** Every exec's script (or argv, for a non-shell exec) and the user it ran as. */
    readonly execs?: Array<{ readonly script: string; readonly user: string | null }>;
    /** Where mints, revocations and execs are logged in order, beside sealant's calls. */
    readonly log?: Array<string>;
    readonly revoked?: Array<{ readonly accountId: string; readonly issuedBefore: number }>;
    readonly forks?: Array<Effect.Effect<void>>;
    readonly grace?: Duration.Duration;
    /** How long each exec takes; it says `exec-done:` in the log once it has. */
    readonly execTakes?: Duration.Duration;
    /** The people who chose their selected agent's login only; nobody unless a test says. */
    readonly selectedOnly?: ReadonlySet<string>;
    /** Whose choice was read, in order. */
    readonly selectedOnlyReads?: Array<string>;
  } = {},
) =>
  Effect.gen(function* () {
    const repo = yield* HarnessLayoutsRepo;
    const identities = yield* LinuxIdentitiesRepo;
    const reads: Array<string> = [];
    // As the engine does at startup: one query.
    const anyRecorded = yield* repo.anyRecorded();
    const steps = makeHarnessLayoutSteps({
      flag,
      repo: {
        ...repo,
        launchLayout: (launchId) =>
          Effect.sync(() => reads.push(launchId)).pipe(Effect.andThen(repo.launchLayout(launchId))),
        worktreeLayout: (worktreeId) =>
          Effect.sync(() => reads.push(`worktree:${worktreeId}`)).pipe(
            Effect.andThen(repo.worktreeLayout(worktreeId)),
          ),
      },
      identities,
      anyRecorded,
      platform: yield* PersonLayoutPlatform,
      organizations: yield* OrganizationMembersRepo,
      sealant: {
        exec: (_workspace, argv, execOptions) => {
          const execs = options.execs;
          return execs === undefined
            ? Effect.die("not in test")
            : Effect.gen(function* () {
                const script = argv[0] === "sh" ? (argv[2] ?? "") : argv.join(" ");
                execs.push({ script, user: execOptions?.user?.name ?? null });
                options.log?.push(`exec:${execOptions?.user?.name ?? "root"}`);
                if (options.execTakes !== undefined) {
                  yield* Effect.sleep(options.execTakes);
                  options.log?.push(`exec-done:${execOptions?.user?.name ?? "root"}`);
                }
                return { exitCode: 0, stdout: "", stderr: "", runId: execRunId };
              });
        },
      },
      harnessHome: "/workspace/harness-home",
      origin: "https://mend.example.com",
      fork: (effect) => Effect.sync(() => options.forks?.push(effect)),
      identityTicket: (input) =>
        Effect.sync(() => {
          options.log?.push(`mint:${input.person.accountId}@${Date.now()}`);
          return "t".repeat(43);
        }),
      discardTicket: () => {},
      writeTokenTicket: (input) =>
        Effect.sync(() => {
          options.log?.push(`write-token:${input.person.accountId}`);
          return "w".repeat(43);
        }),
      endWriteToken: () =>
        Effect.sync(() => {
          options.log?.push("write-token-ended");
        }),
      revokePersonToken: (_launchId, accountId, issuedBefore) =>
        Effect.sync(() => {
          options.log?.push(`revoke:${accountId}`);
          options.revoked?.push({ accountId, issuedBefore: issuedBefore.getTime() });
        }),
      ...(options.grace === undefined ? {} : { loginReleaseGrace: options.grace }),
      selectedOnly: (accountId) =>
        Effect.sync(() => {
          options.selectedOnlyReads?.push(accountId);
          return options.selectedOnly?.has(accountId) === true;
        }),
    });
    return { steps, reads, repo, identities };
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        harnessLayoutReposMemory(state),
        options.platform ?? platformLayer,
        organizationsLayer,
      ),
    ),
  );

/**
 * A create sealant's owner-map guard refused, as Mend's client receives it: the error the SDK's
 * `ready()` throws for the failed workspace, mapped as `createWorkspace` maps it.
 */
const coreRefused = (code: string) =>
  imageBuildFailure(
    toPlatformError(
      new SealantError(
        'Workspace ws-1 reached terminal status "failed" before becoming ready: The workspace was not launched: its capture source names an owner map, and its image\'s sealantd does not report restore.owner_map.',
        { code },
      ),
    ),
  );

const decideInput = (launchId: string, worktree = "wt-1") => ({
  worktreeId: WorktreeId.make(worktree),
  sessionId: "sess-1",
  launchId,
  ownerUserId: "user-alice",
  organizationId: OrganizationId.make("org-1"),
  image: Effect.succeed(noScreen),
  harness: claudeCode(),
  headHasPeople: Effect.succeed(false),
});

/** What a fresh worktree of Alice's is predicted on (`freshLaunchLayout`, `standbyLayoutFor`). */
const freshInput = {
  ownerUserId: "user-alice",
  image: Effect.succeed(noScreen),
  harness: claudeCode(),
};

const settleInput = (launchId: string, stdout: string, worktree = "wt-1") => ({
  launchId,
  worktreeId: WorktreeId.make(worktree),
  workspace,
  stdout,
  // What a Claude launch's create names first since every login its person connected rides it.
  fallback: {
    credentials: { claude: true, codex: true, antigravity: true, github: true },
    dotfiles: [],
  },
});

/** The layout `HarnessLayoutConfig.layer` reads from an environment. */
const flagWith = (env: Record<string, string>) =>
  Effect.runPromise(
    Effect.gen(function* () {
      return (yield* HarnessLayoutConfig).flag;
    }).pipe(
      Effect.provide(
        HarnessLayoutConfig.layer.pipe(
          Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(env))),
        ),
      ),
    ),
  );

describe("MEND_HARNESS_LAYOUT (docs/adr/0016, Delivery 21)", () => {
  it("is person when the operator sets nothing, or sets it empty", async () => {
    expect(await flagWith({})).toBe("person");
    expect(await flagWith({ MEND_HARNESS_LAYOUT: "" })).toBe("person");
  });

  it("is shared when the operator opts out, and person when they name it", async () => {
    expect(await flagWith({ MEND_HARNESS_LAYOUT: "shared" })).toBe("shared");
    expect(await flagWith({ MEND_HARNESS_LAYOUT: "person" })).toBe("person");
  });

  it("refuses a value that is neither", async () => {
    await expect(flagWith({ MEND_HARNESS_LAYOUT: "on" })).rejects.toThrow();
  });
});

describe("the default against images and runtimes that cannot run per person (review of mend#582)", () => {
  const k8s = {
    digest: "sha256:img",
    runtime: "k8s",
    person: false,
    missing: ["sudo-no-new-privileges"],
  };
  /** A shared executor's probe that finds everything a shared executor can see. */
  const probedYes = "mend-layout probed\n";

  it("sealant's no: every fresh launch runs shared, probes nothing, records nothing and retires nothing", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const state = makeHarnessLayoutsMemoryState();
        const { steps } = yield* stepsWith("person", state, {
          platform: platformOf(coreCalls(), { report: k8s }),
        });
        const runs: Array<unknown> = [];
        for (let i = 1; i <= 5; i++) {
          const worktree = `wt-${i}`;
          const layout = yield* steps.decide(decideInput(`launch-${i}`, worktree));
          // Whatever a probe would have found, nothing asked for one.
          yield* steps.settlePrepare({
            layout,
            ...settleInput(`launch-${i}`, probedYes, worktree),
          });
          runs.push({
            layout: layout.layout,
            probe: layout.layout === "shared" ? layout.probe : null,
            retire: yield* steps.nextLaunchPerson({
              worktreeId: WorktreeId.make(worktree),
              ...freshInput,
            }),
            standby: yield* steps.standbyLayoutFor(WorktreeId.make(worktree), freshInput),
          });
        }
        return {
          runs,
          recorded: [...state.capabilities.values()],
          worktrees: [...state.worktrees.values()].filter((wt) => wt.layout !== null),
          fresh: yield* steps.freshLaunchLayout(freshInput),
        };
      }),
    );
    expect(result.runs).toEqual(
      Array.from({ length: 5 }, () => ({
        layout: "shared",
        probe: false,
        retire: false,
        standby: { layout: "shared" },
      })),
    );
    expect(result.recorded).toEqual([]);
    expect(result.worktrees).toEqual([]);
    expect(result.fresh).toEqual({ layout: "shared" });
  });

  it("a Kubernetes runtime whose sealant says yes runs person: sealant's answer passes through", async () => {
    const core = coreCalls();
    const layout = await Effect.runPromise(
      Effect.gen(function* () {
        const { steps } = yield* stepsWith("person", makeHarnessLayoutsMemoryState(), {
          platform: platformOf(core, { report: { ...k8s, person: true, missing: [] } }),
        });
        return yield* steps.decide(decideInput("launch-k8s"));
      }),
    );
    expect(layout).toMatchObject({ layout: "person", runtime: "k8s" });
    expect(core.imageReports).toBe(1);
  });

  it("a sealant without the Kubernetes person layout runs a fresh worktree shared and refuses one already person, on any runtime, naming the Sealant it needs", async () => {
    const obstacle = controlPlaneObstacleOf({
      processUserRoutes: true,
      dotfilesApply: true,
      credentialsPartialPut: true,
      credentialsPiOpencode: true,
      captureOwnerMap: true,
      kubernetesPersonLayout: false,
      workspaceSshUser: true,
      personBinding: true,
      sshKeyRemovalEndsConnections: true,
      connectedAccountDefaults: false,
      connectedAccountLoginClass: false,
      credentialPlacements: false,
      connectedAccountApiKeys: false,
      connectedAccountEndpoints: false,
      inferenceAllowedLogin: false,
      inferenceAntigravity: false,
    });
    for (const report of [k8s, { ...k8s, runtime: "docker", person: true }]) {
      const core = coreCalls();
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const state = makeHarnessLayoutsMemoryState();
          const { steps } = yield* stepsWith("person", state, {
            platform: platformOf(core, { controlPlaneObstacle: obstacle, report }),
          });
          const fresh = yield* steps.decide(decideInput("launch-old-core", "wt-fresh"));
          state.worktrees.set(WorktreeId.make("wt-1"), { layout: "person", requested: null });
          const sticky = yield* steps.decide(decideInput("launch-sticky")).pipe(Effect.flip);
          return { fresh, sticky: sticky.message, recorded: [...state.capabilities.values()] };
        }),
      );
      expect(result.fresh).toMatchObject({ layout: "shared", probe: false });
      expect(result.fresh.layout === "shared" && result.fresh.reason).toContain(obstacle);
      expect(result.sticky).toContain("Sealant 0.40.0 or later");
      expect(result.sticky).toContain("This worktree's sessions are saved per person");
      expect(result.recorded).toEqual([]);
      expect(core.imageReports).toBe(0);
    }
  });

  it("a shared probe's yes is a prediction: the next fresh launch runs person, but nothing is retired until a person prepare confirms it", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const state = makeHarnessLayoutsMemoryState();
        const { steps } = yield* stepsWith("person", state, {
          platform: platformOf(coreCalls(), {
            report: { digest: "sha256:img", runtime: "docker", person: null, missing: [] },
          }),
        });
        const first = yield* steps.decide(decideInput("launch-1", "wt-1"));
        yield* steps.settlePrepare({
          layout: first,
          ...settleInput("launch-1", probedYes, "wt-1"),
        });
        const predicted = {
          fresh: (yield* steps.freshLaunchLayout(freshInput))?.layout,
          retire: yield* steps.nextLaunchPerson({
            worktreeId: WorktreeId.make("wt-1"),
            ...freshInput,
          }),
        };
        const second = yield* steps.decide(decideInput("launch-2", "wt-2"));
        yield* steps.settlePrepare({
          layout: second,
          ...settleInput("launch-2", "mend-layout probed\nmend-layout ready\n", "wt-2"),
        });
        return {
          first: first.layout === "shared" ? first.probe : null,
          predicted,
          second: second.layout,
          retire: yield* steps.nextLaunchPerson({
            worktreeId: WorktreeId.make("wt-1"),
            ...freshInput,
          }),
          recorded: [...state.capabilities.values()].map((record) => ({
            person: record.person,
            confirmed: record.confirmed,
          })),
        };
      }),
    );
    expect(result).toEqual({
      first: true,
      predicted: { fresh: "person", retire: false },
      second: "person",
      retire: true,
      recorded: [{ person: true, confirmed: true }],
    });
  });

  it("a new image's first shared launch answers for the launches after its build, in its own worktree too", async () => {
    // sealant reports a digest only once the image is built: the first launch records under the
    // image's spec, and the launches after the build ask under its digest (box, next.721).
    const can: { report: ImageReport } = {
      report: { digest: null, runtime: "docker", person: null, missing: [] },
    };
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const state = makeHarnessLayoutsMemoryState();
        const { steps } = yield* stepsWith("person", state, {
          platform: platformOf(coreCalls(), can),
        });
        const first = yield* steps.decide(decideInput("launch-1", "wt-1"));
        yield* steps.settlePrepare({
          layout: first,
          ...settleInput("launch-1", probedYes, "wt-1"),
        });
        can.report = { ...can.report, digest: "sha256:built" };
        const predicted = (yield* steps.freshLaunchLayout(freshInput))?.layout;
        // A new executor in the worktree whose first launch ran shared.
        const again = yield* steps.decide(decideInput("launch-2", "wt-1"));
        yield* steps.settlePrepare({
          layout: again,
          ...settleInput("launch-2", "mend-layout probed\nmend-layout ready\n", "wt-1"),
        });
        const fresh = yield* steps.decide(decideInput("launch-3", "wt-2"));
        return {
          first:
            first.layout === "shared" ? { reason: first.reason, imageKey: first.imageKey } : null,
          predicted,
          again: again.layout,
          fresh: fresh.layout,
          worktree: state.worktrees.get(WorktreeId.make("wt-1"))?.layout ?? null,
          recorded: [...state.capabilities.values()].map((record) => ({
            key: record.imageKey,
            person: record.person,
            confirmed: record.confirmed,
          })),
        };
      }),
    );
    expect(result.first?.reason).toBe(
      "per-person users not yet known for this image; checked while this workspace starts",
    );
    expect(result.first?.imageKey).toMatch(/^spec:/);
    expect(result).toMatchObject({
      predicted: "person",
      again: "person",
      fresh: "person",
      worktree: "person",
    });
    expect(result.recorded).toEqual([
      { key: result.first?.imageKey, person: true, confirmed: false },
      { key: "digest:sha256:built", person: true, confirmed: true },
    ]);
  });

  it("sealant's own answer for a built image beats what was recorded under its spec", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const state = makeHarnessLayoutsMemoryState();
        const spec = imageLayoutKeyOf(noScreen, null);
        state.capabilities.set(`${spec}\u0000docker`, {
          imageKey: spec,
          runtime: "docker",
          person: false,
          missing: ["no sudo"],
          confirmed: true,
          observedAt: new Date(),
        });
        const decideWith = (report: ImageReport) =>
          stepsWith("person", state, { platform: platformOf(coreCalls(), { report }) }).pipe(
            Effect.flatMap(({ steps }) => steps.decide(decideInput("launch-1"))),
            Effect.map((layout) => layout.layout),
          );
        return {
          unbuilt: yield* decideWith({
            digest: null,
            runtime: "docker",
            person: null,
            missing: [],
          }),
          silent: yield* decideWith({
            digest: "sha256:built",
            runtime: "docker",
            person: null,
            missing: [],
          }),
          coreYes: yield* decideWith({
            digest: "sha256:built",
            runtime: "docker",
            person: true,
            missing: [],
          }),
        };
      }),
    );
    expect(result).toEqual({ unbuilt: "shared", silent: "shared", coreYes: "person" });
  });

  it("a person prepare under no-new-privileges falls back to shared on a fresh worktree, which stays without a layout", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const state = makeHarnessLayoutsMemoryState();
        const { steps } = yield* stepsWith("person", state);
        const decided = yield* steps.decide(decideInput("launch-nnp"));
        const settled = yield* steps.settlePrepare({
          layout: decided,
          ...settleInput(
            "launch-nnp",
            `mend-layout missing ${NO_NEW_PRIVILEGES_MISSING}\nmend-layout probed\n`,
          ),
        });
        return {
          decided: decided.layout,
          settled,
          worktree: (yield* steps.layoutOfLaunch("launch-nnp")) === "shared",
          layout: state.worktrees.get(WorktreeId.make("wt-1"))?.layout ?? null,
          recorded: [...state.capabilities.values()].map((record) => ({
            person: record.person,
            confirmed: record.confirmed,
          })),
          next: yield* steps.decide(decideInput("launch-after", "wt-2")),
        };
      }),
    );
    expect(result.decided).toBe("person");
    expect(result.settled).toMatchObject({
      layout: "shared",
      fallback: `this image cannot run per-person users (${NO_NEW_PRIVILEGES_MISSING}), so this workspace takes one person`,
    });
    expect(result.worktree).toBe(true);
    expect(result.layout).toBeNull();
    expect(result.recorded).toEqual([{ person: false, confirmed: true }]);
    // The image's answer stands: the next fresh launch runs shared, probing nothing.
    expect(result.next).toMatchObject({ layout: "shared", probe: false });
  });
});

describe("a recorded no, checked again or kept (review 2 of mend#582)", () => {
  const IMAGE = "digest:sha256:img\u0000docker";
  const unknown = { digest: "sha256:img", runtime: "docker", person: null, missing: [] };
  const recordNo = (state: HarnessLayoutsMemoryState, missing: ReadonlyArray<string>, ageMs = 0) =>
    state.capabilities.set(IMAGE, {
      imageKey: "digest:sha256:img",
      runtime: "docker",
      person: false,
      missing,
      confirmed: true,
      observedAt: new Date(Date.now() - ageMs),
    });
  /** Two fresh launches over the record: the first's shared probe answers `probe`. */
  const twoLaunches = (
    state: HarnessLayoutsMemoryState,
    report: {
      readonly digest: string | null;
      readonly runtime: string | null;
      readonly person: boolean | null;
      readonly missing: ReadonlyArray<string>;
    },
    probe = "mend-layout probed\n",
  ) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { steps } = yield* stepsWith("person", state, {
          platform: platformOf(coreCalls(), { report }),
        });
        const first = yield* steps.decide(decideInput("launch-1", "wt-1"));
        yield* steps.settlePrepare({ layout: first, ...settleInput("launch-1", probe, "wt-1") });
        const second = yield* steps.decide(decideInput("launch-2", "wt-2"));
        return {
          first:
            first.layout === "shared" ? { layout: "shared", probe: first.probe } : first.layout,
          second: second.layout,
          record: state.capabilities.get(IMAGE),
        };
      }),
    );

  it("heals a no a shared workspace can see: the next shared launch checks again, and its yes replaces it", async () => {
    const state = makeHarnessLayoutsMemoryState();
    recordNo(state, ["no ACLs on /workspace"]);
    const result = await twoLaunches(state, unknown);
    expect(result.first).toEqual({ layout: "shared", probe: true });
    expect(result.second).toBe("person");
    expect(result.record).toMatchObject({ person: true, confirmed: false });
  });

  it("checks again at once a no migration 0138 left naming only tools, never the no it pruned", async () => {
    const pruned = makeHarnessLayoutsMemoryState();
    recordNo(pruned, ["no setfacl", "no sudo"]);
    expect(await twoLaunches(pruned, unknown)).toMatchObject({
      first: { layout: "shared", probe: true },
      second: "person",
    });
    const before = makeHarnessLayoutsMemoryState();
    recordNo(before, ["no setfacl", NO_NEW_PRIVILEGES_MISSING, "no sudo"], PASSING_NO_KEPT_MS * 10);
    expect(await twoLaunches(before, unknown)).toMatchObject({
      first: { layout: "shared", probe: false },
      second: "shared",
    });
  });

  it("keeps a passing failure for a day, then checks again", async () => {
    const fresh = makeHarnessLayoutsMemoryState();
    recordNo(fresh, ["the users could not be made"]);
    expect(await twoLaunches(fresh, unknown)).toMatchObject({
      first: { layout: "shared", probe: false },
      second: "shared",
      record: { person: false, missing: ["the users could not be made"] },
    });
    const old = makeHarnessLayoutsMemoryState();
    recordNo(old, ["mb6r4kq2d: useradd: cannot lock /etc/passwd"], PASSING_NO_KEPT_MS + 1);
    expect(await twoLaunches(old, unknown)).toMatchObject({
      first: { layout: "shared", probe: true },
      second: "person",
      record: { person: true, confirmed: false },
    });
  });

  it("an image sealant could not check replaces an unconfirmed answer: a fresh worktree's next launch runs shared, and a day on one checks again", async () => {
    const state = makeHarnessLayoutsMemoryState();
    state.capabilities.set(IMAGE, {
      imageKey: "digest:sha256:img",
      runtime: "docker",
      person: true,
      missing: [],
      confirmed: false,
      observedAt: new Date(),
    });
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const { steps } = yield* stepsWith("person", state, {
          platform: platformOf(coreCalls(), { report: unknown }),
        });
        const first = yield* steps.decide(decideInput("launch-1", "wt-1"));
        const refused = yield* steps.refusedOwnerMap({
          layout: first,
          launchId: "launch-1",
          error: coreRefused("owner-map-unverified"),
        });
        const next = yield* steps.decide(decideInput("launch-2", "wt-2"));
        const recorded = state.capabilities.get(IMAGE);
        if (recorded !== undefined) {
          state.capabilities.set(IMAGE, {
            ...recorded,
            observedAt: new Date(Date.now() - PASSING_NO_KEPT_MS),
          });
        }
        const dayOn = yield* steps.decide(decideInput("launch-3", "wt-3"));
        return { first: first.layout, refused: refused?.message ?? null, next, dayOn, recorded };
      }),
    );
    expect(result.first).toBe("person");
    expect(result.refused).toBe(UNCHECKED_IMAGE_REFUSAL);
    expect(result.recorded).toMatchObject({
      person: false,
      missing: ["the image could not be checked"],
      confirmed: false,
    });
    expect(result.next).toMatchObject({ layout: "shared", probe: false });
    expect(result.dayOn).toMatchObject({ layout: "shared", probe: true });
  });

  it("an image sealant could not check never replaces a confirmed yes: the next launch runs person", async () => {
    const state = makeHarnessLayoutsMemoryState();
    state.capabilities.set(IMAGE, {
      imageKey: "digest:sha256:img",
      runtime: "docker",
      person: true,
      missing: [],
      confirmed: true,
      observedAt: new Date(),
    });
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const { steps } = yield* stepsWith("person", state, {
          platform: platformOf(coreCalls(), { report: unknown }),
        });
        const first = yield* steps.decide(decideInput("launch-1", "wt-1"));
        const refused = yield* steps.refusedOwnerMap({
          layout: first,
          launchId: "launch-1",
          error: coreRefused("owner-map-unverified"),
        });
        const next = yield* steps.decide(decideInput("launch-2", "wt-2"));
        return { refused: refused?.message ?? null, next: next.layout };
      }),
    );
    expect(result.refused).toBe(UNCHECKED_IMAGE_REFUSAL);
    expect(state.capabilities.get(IMAGE)).toMatchObject({ person: true, confirmed: true });
    expect(result.next).toBe("person");
  });

  it("a no made only of passing failures does not refuse a worktree already person: it launches person, and sealant decides", async () => {
    const launch = (missing: ReadonlyArray<string>) => {
      const state = makeHarnessLayoutsMemoryState();
      state.worktrees.set(WorktreeId.make("wt-1"), { layout: "person", requested: null });
      recordNo(state, missing);
      return Effect.runPromise(
        Effect.gen(function* () {
          const { steps } = yield* stepsWith("person", state, {
            platform: platformOf(coreCalls(), { report: unknown }),
          });
          const decided = yield* Effect.exit(steps.decide(decideInput("launch-1", "wt-1")));
          if (decided._tag === "Failure") return { decided: "refused" } as const;
          const refused = yield* steps.refusedOwnerMap({
            layout: decided.value,
            launchId: "launch-1",
            error: coreRefused("owner-map-unverified"),
          });
          return {
            decided: decided.value.layout,
            refused: refused?.message ?? null,
            worktree: state.worktrees.get(WorktreeId.make("wt-1"))?.layout ?? null,
          };
        }),
      );
    };
    for (const missing of [
      ["the image could not be checked"],
      ["the users could not be made", "mb6r4kq2d: useradd: cannot lock /etc/passwd"],
    ]) {
      expect(await launch(missing)).toEqual({
        decided: "person",
        refused: UNCHECKED_IMAGE_REFUSAL,
        worktree: "person",
      });
    }
    expect(await launch(["no sudo", "the image could not be checked"])).toEqual({
      decided: "refused",
    });
  });

  it("never checks again over no-new-privileges or an owner map refused, however old", async () => {
    for (const missing of [
      [NO_NEW_PRIVILEGES_MISSING],
      ["its sealantd does not restore files per person"],
      ["no sudo", NO_NEW_PRIVILEGES_MISSING],
    ]) {
      const state = makeHarnessLayoutsMemoryState();
      recordNo(state, missing, PASSING_NO_KEPT_MS * 10);
      expect(await twoLaunches(state, unknown)).toMatchObject({
        first: { layout: "shared", probe: false },
        second: "shared",
        record: { person: false, missing, confirmed: true },
      });
    }
  });

  it("never checks again against sealant's explicit no, and sealant's no beats a probe's unconfirmed yes", async () => {
    const coreNo = { digest: "sha256:img", runtime: "docker", person: false, missing: ["no sudo"] };
    const recorded = makeHarnessLayoutsMemoryState();
    recordNo(recorded, ["no ACLs on /workspace"]);
    expect(await twoLaunches(recorded, coreNo)).toMatchObject({
      first: { layout: "shared", probe: false },
      second: "shared",
    });
    const guessed = makeHarnessLayoutsMemoryState();
    guessed.capabilities.set(IMAGE, {
      imageKey: "digest:sha256:img",
      runtime: "docker",
      person: true,
      missing: [],
      confirmed: false,
      observedAt: new Date(),
    });
    expect(await twoLaunches(guessed, coreNo)).toMatchObject({
      first: { layout: "shared", probe: false },
      second: "shared",
    });
  });

  it("a probe that checked again replaces only the no it checked: a newer answer stays", async () => {
    const state = makeHarnessLayoutsMemoryState();
    recordNo(state, ["no ACLs on /workspace"]);
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const { steps } = yield* stepsWith("person", state, {
          platform: platformOf(coreCalls(), { report: unknown }),
        });
        const first = yield* steps.decide(decideInput("launch-1", "wt-1"));
        // Meanwhile a per-person executor found no-new-privileges.
        recordNo(state, [NO_NEW_PRIVILEGES_MISSING]);
        yield* steps.settlePrepare({
          layout: first,
          ...settleInput("launch-1", "mend-layout probed\n", "wt-1"),
        });
        return state.capabilities.get(IMAGE);
      }),
    );
    expect(result).toMatchObject({ person: false, missing: [NO_NEW_PRIVILEGES_MISSING] });
  });

  it("rules out sealant's Cloudflare runtime before any launch: none is refused to learn it", async () => {
    const state = makeHarnessLayoutsMemoryState();
    const result = await twoLaunches(state, {
      digest: "sha256:img",
      runtime: "cloudflare",
      person: null,
      missing: [],
    });
    expect(result).toMatchObject({ first: { layout: "shared", probe: false }, second: "shared" });
    expect(state.capabilities.size).toBe(0);
  });

  it("asks a Kubernetes runtime like any other: an unknown image probes", async () => {
    for (const runtime of ["k8s", "k3s"]) {
      const result = await twoLaunches(makeHarnessLayoutsMemoryState(), {
        digest: "sha256:img",
        runtime,
        person: null,
        missing: [],
      });
      expect(result.first).toEqual({ layout: "shared", probe: true });
    }
  });

  it("retires a person worktree's shared executor on the worktree's own record, confirmed or not (N2)", async () => {
    const state = makeHarnessLayoutsMemoryState();
    state.worktrees.set(WorktreeId.make("wt-1"), { layout: "person", requested: null });
    state.capabilities.set(IMAGE, {
      imageKey: "digest:sha256:img",
      runtime: "docker",
      person: true,
      missing: [],
      confirmed: false,
      observedAt: new Date(),
    });
    const next = await Effect.runPromise(
      Effect.gen(function* () {
        const { steps } = yield* stepsWith("person", state, {
          platform: platformOf(coreCalls(), { report: unknown }),
        });
        return yield* steps.nextLaunchPerson({
          worktreeId: WorktreeId.make("wt-1"),
          ...freshInput,
        });
      }),
    );
    expect(next).toBe(true);
  });

  it("a claimed standby's shared decision stands against a yes learnt since, and a head with people keeps a standby away (N7)", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const { steps } = yield* stepsWith("person", makeHarnessLayoutsMemoryState());
        const claimed = yield* steps.decide({
          ...decideInput("launch-standby"),
          standby: "shared",
        });
        const plain = yield* steps.decide(decideInput("launch-cold", "wt-2"));
        return {
          claimed,
          plain: plain.layout,
          withPeople: yield* steps.standbyLayoutFor(
            WorktreeId.make("wt-3"),
            freshInput,
            Effect.succeed(true),
          ),
        };
      }),
    );
    expect(result.claimed).toMatchObject({ layout: "shared", reason: STANDBY_REASON });
    expect(result.plain).toBe("person");
    expect(result.withPeople).toBeNull();
  });

  it("a claimed person standby's person decision stands against a no learnt since: its prepare checks the image and falls back, never fails the launch (N7)", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const state = makeHarnessLayoutsMemoryState();
        const { steps } = yield* stepsWith("person", state, {
          platform: platformOf(coreCalls(), {
            report: { digest: "sha256:img", runtime: "docker", person: true, missing: [] },
          }),
        });
        const before = yield* steps.freshLaunchLayout(freshInput);
        // A cold launch's prepare finds the image cannot run it, between the claim and its launch.
        const cold = yield* steps.decide(decideInput("launch-cold", "wt-2"));
        yield* steps.settlePrepare({
          layout: cold,
          ...settleInput("launch-cold", "mend-layout probed\nmend-layout missing sudo\n", "wt-2"),
        });
        const claimed = yield* steps.decide({
          ...decideInput("launch-standby"),
          standby: "person",
        });
        return {
          before,
          after: yield* steps.freshLaunchLayout(freshInput),
          claimed: claimed.layout === "person" ? claimed.onMissing : claimed.layout,
        };
      }),
    );
    expect(result.before).toMatchObject({ layout: "person", runtime: "docker" });
    expect(result.after).toEqual({ layout: "shared" });
    expect(result.claimed).toBe("fallback");
  });

  it("the layout cannot be told while the control plane cannot be asked: the pool keeps what it has (N7)", async () => {
    const fresh = await Effect.runPromise(
      Effect.gen(function* () {
        const { steps } = yield* stepsWith("person", makeHarnessLayoutsMemoryState(), {
          platform: platformOf(coreCalls(), { controlPlaneObstacle: CONTROL_PLANE_UNREADABLE }),
        });
        return yield* steps.freshLaunchLayout(freshInput);
      }),
    );
    expect(fresh).toBeNull();
  });
});

describe("the layout each launch runs, as the channel reads it (docs/adr/0016)", () => {
  it("stays person through prepare and after, even when the cache flushes mid-prepare", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const { steps } = yield* stepsWith("person", makeHarnessLayoutsMemoryState());
        const layout = yield* steps.decide(decideInput("launch-person"));
        // Every launch's first channel request looks its layout up: 2,048 of them, then the
        // identity pickup of this launch's prepare, which asks inside prepare's own exec.
        for (let i = 0; i < 2_048; i++) yield* steps.layoutOfLaunch(`launch-${i}`);
        const duringPrepare = yield* steps.layoutOfLaunch("launch-person");
        const settled = yield* steps.settlePrepare({
          layout,
          ...settleInput(
            "launch-person",
            "mend-layout probed\nmend-layout made mxlcv7ihf\nmend-layout ready\n",
          ),
        });
        for (let i = 2_048; i < 4_096; i++) yield* steps.layoutOfLaunch(`launch-${i}`);
        return {
          decided: layout.layout,
          duringPrepare,
          settled: settled.layout,
          afterConfirm: yield* steps.layoutOfLaunch("launch-person"),
        };
      }),
    );
    expect(result).toEqual({
      decided: "person",
      duringPrepare: "person",
      settled: "person",
      afterConfirm: "person",
    });
  });

  it("with the flag off and nothing recorded, reads nothing, before and after a restart", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const state = makeHarnessLayoutsMemoryState();
        const before = yield* stepsWith("shared", state);
        yield* before.steps.decide(decideInput("launch-live"));
        yield* before.steps.mayRunPerson(WorktreeId.make("wt-1"));
        yield* before.steps.standbyLayoutFor(WorktreeId.make("wt-1"), freshInput);
        // Mend restarts: a new process, its cache empty, the launch still live.
        const after = yield* stepsWith("shared", state);
        const layouts = [
          yield* after.steps.layoutOfLaunch("launch-live"),
          yield* after.steps.layoutOfLaunch("launch-from-before"),
        ];
        const runsPerson = yield* after.steps.mayRunPerson(WorktreeId.make("wt-1"));
        const standby = yield* after.steps.standbyLayoutFor(WorktreeId.make("wt-1"), freshInput);
        yield* after.steps.decide(decideInput("launch-next"));
        return { layouts, runsPerson, standby, reads: [...before.reads, ...after.reads] };
      }),
    );
    expect(result).toEqual({
      layouts: ["shared", "shared"],
      runsPerson: false,
      standby: { layout: "shared" },
      reads: [],
    });
  });

  it("with the flag off, asks nothing until Mend itself records a layout, then reads it", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const state = makeHarnessLayoutsMemoryState();
        const { steps, reads } = yield* stepsWith("shared", state);
        const before = {
          possible: steps.personPossible(),
          runsPerson: yield* steps.mayRunPerson(WorktreeId.make("wt-1")),
        };
        // The operator's `harnessLayout` on a start that made the worktree: the engine's own
        // write path notes it, and from then on the steps read the store.
        state.worktrees.set(WorktreeId.make("wt-1"), { layout: "person", requested: null });
        steps.noteRecorded();
        const after = {
          possible: steps.personPossible(),
          runsPerson: yield* steps.mayRunPerson(WorktreeId.make("wt-1")),
        };
        return { before, after, reads };
      }),
    );
    expect(result).toEqual({
      before: { possible: false, runsPerson: false },
      after: { possible: true, runsPerson: true },
      reads: ["worktree:wt-1"],
    });
  });

  it("with the flag on, a person layout is always possible", async () => {
    const possible = await Effect.runPromise(
      Effect.gen(function* () {
        const { steps } = yield* stepsWith("person", makeHarnessLayoutsMemoryState());
        return steps.personPossible();
      }),
    );
    expect(possible).toBe(true);
  });

  it("with the flag off, a person worktree recorded before a restart is still read, and still person", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const state = makeHarnessLayoutsMemoryState();
        state.worktrees.set(WorktreeId.make("wt-1"), { layout: "person", requested: null });
        const { steps, reads } = yield* stepsWith("shared", state);
        return { runsPerson: yield* steps.mayRunPerson(WorktreeId.make("wt-1")), reads };
      }),
    );
    expect(result).toEqual({ runsPerson: true, reads: ["worktree:wt-1"] });
  });

  it("with the flag off, the layout is known at decide: the channel never reads it from the store", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const state = makeHarnessLayoutsMemoryState();
        const { steps, reads } = yield* stepsWith("shared", state);
        yield* steps.decide(decideInput("launch-shared"));
        const layouts = [];
        for (let i = 0; i < 5; i++) layouts.push(yield* steps.layoutOfLaunch("launch-shared"));
        return { layouts, reads, recorded: state.launches.size };
      }),
    );
    expect(result).toEqual({ layouts: Array(5).fill("shared"), reads: [], recorded: 0 });
  });

  it("refuses a person launch whose people could not be given their identity, with words to try again", async () => {
    const failure = await Effect.runPromise(
      Effect.gen(function* () {
        const state = makeHarnessLayoutsMemoryState();
        const { steps } = yield* stepsWith("person", state);
        const layout = yield* steps.decide(decideInput("launch-identity"));
        const refused = yield* steps
          .settlePrepare({
            layout,
            ...settleInput(
              "launch-identity",
              "mend-layout probed\nmend-layout made mxlcv7ihf\n" +
                "mend-layout failed mxlcv7ihf identity: the pickup could not reach Mend\n",
            ),
          })
          .pipe(Effect.flip);
        return { message: refused.message, capabilities: state.capabilities.size };
      }),
    );
    expect(failure.message).toBe(
      "This workspace could not give each person their Mend identity (mxlcv7ihf: identity: the pickup could not reach Mend). Nothing was started; the next launch tries again.",
    );
    expect(failure.message).not.toContain("image");
    // Nothing is held against the image.
    expect(failure.capabilities).toBe(0);
  });
});

/** What a partial POST answers for a provider sealant left out (sealant#337). */
const skipped = (
  provider: LoginProvider,
  reason: LoginSkip["reason"],
): ReadonlyArray<LoginSkip> => [{ provider, reason, message: `${provider}: ${reason}` }];
const notConnected = (provider: LoginProvider) => skipped(provider, "connected-account-missing");
const needsReconnect = (provider: LoginProvider) => skipped(provider, "connected-account-invalid");

describe("the workspace's own answer at prepare (sealant#343)", () => {
  const settleWith = (
    workspaceProcessUser: "supported" | "unsupported" | "unknown",
    worktree: "fresh" | "person",
  ) => {
    const core = coreCalls();
    const state = makeHarnessLayoutsMemoryState();
    return Effect.runPromise(
      Effect.gen(function* () {
        if (worktree === "person") {
          state.worktrees.set(WorktreeId.make("wt-1"), { layout: "person", requested: null });
        }
        const { steps, identities } = yield* stepsWith("person", state, {
          platform: platformOf(core, { workspaceProcessUser }),
        });
        const layout = yield* steps.decide(decideInput("launch-ws"));
        const alice = yield* identities.ensureIdentity("user-alice");
        const settled = yield* steps
          .settlePrepare({
            layout,
            ...settleInput(
              "launch-ws",
              `mend-layout probed\nmend-layout made ${alice.name}\nmend-layout ready\n`,
            ),
          })
          .pipe(Effect.result);
        return {
          settled,
          layout: yield* steps.layoutOfLaunch("launch-ws"),
          recorded: [...state.capabilities.values()].map((record) => [
            record.person,
            record.missing,
          ]),
        };
      }),
    );
  };

  it("runs a person launch only where the workspace says it can", async () => {
    const yes = await settleWith("supported", "fresh");
    expect(yes.settled._tag === "Success" ? yes.settled.success.layout : null).toBe("person");
  });

  it("falls a fresh worktree back to one person on an image whose sealantd cannot, and records it", async () => {
    const no = await settleWith("unsupported", "fresh");
    expect(no.settled._tag === "Success" ? no.settled.success : null).toMatchObject({
      layout: "shared",
      fallback:
        "this image cannot run per-person users (its sealantd cannot run processes as a user), so this workspace takes one person",
    });
    expect(no.layout).toBe("shared");
    expect(no.recorded).toContainEqual([false, ["its sealantd cannot run processes as a user"]]);
  });

  it("takes unknown as no, without holding it against the image, and refuses a person worktree", async () => {
    const unknown = await settleWith("unknown", "fresh");
    expect(unknown.layout).toBe("shared");
    expect(unknown.recorded.some(([person]) => person === false)).toBe(false);
    const sticky = await settleWith("unsupported", "person");
    expect(sticky.settled._tag === "Failure" ? sticky.settled.failure.message : null).toContain(
      "its sealantd cannot run processes as a user",
    );
  });
});

describe("users that could not be made in an image that can run them (SLNT-1013)", () => {
  /** A prepare on a worktree that ran per person (refused) or a fresh one (falls back). */
  const settleWith = (worktree: "fresh" | "person", stdout: string) => {
    const state = makeHarnessLayoutsMemoryState();
    return Effect.runPromise(
      Effect.gen(function* () {
        if (worktree === "person") {
          state.worktrees.set(WorktreeId.make("wt-1"), { layout: "person", requested: null });
        }
        const { steps } = yield* stepsWith("person", state);
        const layout = yield* steps.decide(decideInput("launch-users"));
        const settled = yield* steps
          .settlePrepare({ layout, ...settleInput("launch-users", stdout) })
          .pipe(Effect.result);
        return {
          settled,
          recorded: [...state.capabilities.values()].map((record) => [
            record.person,
            record.missing,
          ]),
        };
      }),
    );
  };
  const clash =
    "mend-layout probed\nmend-layout failed mdflf76rx useradd: UID 40001 is not unique \n";

  it("refuses with what failed and words to start again, never to pick another image", async () => {
    const { settled, recorded } = await settleWith("person", clash);
    const message = settled._tag === "Failure" ? settled.failure.message : null;
    expect(message).toBe(
      "This workspace could not make its per-person users (mdflf76rx: useradd: UID 40001 is not unique). Nothing was started; start the session again.",
    );
    expect(message).not.toContain("Pick an image");
    expect(message).not.toContain("new worktree");
    // A failure to make users is never the image's.
    expect(recorded).toEqual([]);
  });

  it("says the users could not be made when the prepare named nobody", async () => {
    const { settled } = await settleWith("person", "mend-layout probed\n");
    expect(settled._tag === "Failure" ? settled.failure.message : null).toBe(
      "This workspace could not make its per-person users. Nothing was started; start the session again.",
    );
  });

  it("falls a fresh worktree back to one person saying the users could not be made, not that the image cannot", async () => {
    const { settled, recorded } = await settleWith("fresh", clash);
    expect(settled._tag === "Success" ? settled.success : null).toMatchObject({
      layout: "shared",
      fallback:
        "the per-person users could not be made (mdflf76rx: useradd: UID 40001 is not unique), so this workspace takes one person",
    });
    expect(recorded).toEqual([]);
  });

  it("still says the image cannot, and records it, when the probe found something missing", async () => {
    const { settled, recorded } = await settleWith(
      "person",
      "mend-layout missing no sudo\nmend-layout probed\n",
    );
    expect(settled._tag === "Failure" ? settled.failure.message : null).toBe(
      "This worktree's sessions are saved per person, and its image cannot run per-person users (no sudo). Pick an image that can, or start a new worktree.",
    );
    expect(recorded).toEqual([[false, ["no sudo"]]]);
  });
});

describe("a control plane that cannot run the person layout (review of mend#569, P3-4)", () => {
  const obstacle =
    "the Sealant control plane does not run processes as a user (it does not report processUser)";
  it("decides a fresh worktree shared with its reason, before create and before asking about the image", async () => {
    const core = coreCalls();
    const layout = await Effect.runPromise(
      Effect.gen(function* () {
        const { steps } = yield* stepsWith("person", makeHarnessLayoutsMemoryState(), {
          platform: platformOf(core, { controlPlaneObstacle: obstacle }),
        });
        return yield* steps.decide(decideInput("launch-old-core"));
      }),
    );
    expect(layout).toMatchObject({ layout: "shared", source: "capability" });
    expect(layout.layout === "shared" ? layout.reason : null).toContain(obstacle);
    expect(core.imageReports).toBe(0);
    expect(core.controlPlaneReads).toBe(1);
  });

  it("refuses a worktree already person, naming it, and asks nothing with the flag off", async () => {
    const core = coreCalls();
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const state = makeHarnessLayoutsMemoryState();
        state.worktrees.set(WorktreeId.make("wt-1"), { layout: "person", requested: null });
        const { steps } = yield* stepsWith("shared", state, {
          platform: platformOf(core, { controlPlaneObstacle: obstacle }),
        });
        const refused = yield* steps.decide(decideInput("launch-sticky")).pipe(Effect.flip);
        const off = yield* stepsWith("shared", makeHarnessLayoutsMemoryState(), {
          platform: platformOf(core, { controlPlaneObstacle: obstacle }),
        });
        const reads = core.controlPlaneReads;
        yield* off.steps.decide({
          ...decideInput("launch-off"),
          worktreeId: WorktreeId.make("wt-9"),
        });
        return { message: refused.message, reads, after: core.controlPlaneReads };
      }),
    );
    expect(result.message).toContain(obstacle);
    expect(result.after).toBe(result.reads);
  });
});

describe("standbys and person launches (docs/adr/0016; sealant#333)", () => {
  it("a standby serves a fresh worktree in the layout its launch is predicted, and no worktree already person or asked for per person: its owner map is read only at boot", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const flagOn = yield* stepsWith("person", makeHarnessLayoutsMemoryState());
        const personWorktree = makeHarnessLayoutsMemoryState();
        personWorktree.worktrees.set(WorktreeId.make("wt-1"), {
          layout: "person",
          requested: null,
        });
        const recorded = yield* stepsWith("shared", personWorktree);
        const asked = makeHarnessLayoutsMemoryState();
        asked.worktrees.set(WorktreeId.make("wt-1"), { layout: null, requested: "person" });
        const operator = yield* stepsWith("shared", asked);
        const off = yield* stepsWith("shared", makeHarnessLayoutsMemoryState());
        const wt = WorktreeId.make("wt-1");
        return [
          yield* flagOn.steps.standbyLayoutFor(wt, freshInput),
          yield* recorded.steps.standbyLayoutFor(wt, freshInput),
          yield* operator.steps.standbyLayoutFor(wt, freshInput),
          yield* off.steps.standbyLayoutFor(wt, freshInput),
        ];
      }),
    );
    expect(result).toEqual([
      { layout: "person", imageKey: expect.any(String), runtime: expect.any(String) },
      null,
      null,
      { layout: "shared" },
    ]);
  });
});

/** `refusedAccountOf` over an error with these fields. */
const refusedOf = (fields: { code: string; status: number; provider?: string; message: string }) =>
  refusedAccountOf(new SealantPlatformError({ ...fields, cause: null }));

/** sealant's answer to a write whose script exited 1 (the box, 2026-10-09, mend 0.36.0-next.652). */
const unconfirmed = (home: string) =>
  new SealantPlatformError({
    code: "WorkspaceBadGatewayError",
    status: 502,
    message: `The workspace's executor did not confirm the write into ${home}: the write exited with 1. The home's record is unchanged (it holds nothing); put again, or release it.`,
    cause: null,
  });

/** A Claude key sealant placed in `home`, as its receipt says. */
const keyIn = (home: string) =>
  ({ kind: "api-key", suffix: "a1b2", keyPath: `${home}/.sealant/keys/plc_1` }) as const;

describe("logins per person (docs/adr/0016, decision 5)", () => {
  interface Executor {
    readonly steps: ReturnType<typeof makeHarnessLayoutSteps>;
    readonly repo: HarnessLayoutsRepo["Service"];
    readonly identities: LinuxIdentitiesRepo["Service"];
    readonly execs: Array<{ readonly script: string; readonly user: string | null }>;
    readonly log: Array<string>;
    readonly revoked: Array<{ readonly accountId: string; readonly issuedBefore: number }>;
    readonly forks: Array<Effect.Effect<void>>;
    readonly state: HarnessLayoutsMemoryState;
    /** Whose "only the selected agent's login" was read, in order. */
    readonly selectedOnlyReads: Array<string>;
  }

  /**
   * Alice's person launch, prepared (unless `prepared` is false: a Mend that restarted, whose
   * memory of the executor is empty); then whatever `then` does with its steps.
   */
  const withPersonExecutorEffect = <A, E>(
    core: CoreCalls,
    then: (executor: Executor) => Effect.Effect<A, E>,
    options: {
      readonly grace?: Duration.Duration;
      readonly prepared?: boolean;
      readonly createHome?: (home: string) => CoreCalls["homes"];
      readonly execTakes?: Duration.Duration;
      readonly selectedOnly?: ReadonlySet<string>;
      /** What Alice's create named first, when it named more than it was made with. */
      readonly createAsked?: WorkspaceCredentialsOptions;
      readonly createdWith?: WorkspaceCredentialsOptions;
    } = {},
  ) =>
    Effect.gen(function* () {
      const execs: Array<{ readonly script: string; readonly user: string | null }> = [];
      const log: Array<string> = [];
      const revoked: Array<{ readonly accountId: string; readonly issuedBefore: number }> = [];
      const forks: Array<Effect.Effect<void>> = [];
      const selectedOnlyReads: Array<string> = [];
      const state = makeHarnessLayoutsMemoryState();
      const first = yield* stepsWith("person", state, {
        platform: platformOf(core),
        execs,
        log,
        revoked,
        forks,
        grace: options.grace ?? Duration.zero,
        ...(options.execTakes === undefined ? {} : { execTakes: options.execTakes }),
        ...(options.selectedOnly === undefined ? {} : { selectedOnly: options.selectedOnly }),
        selectedOnlyReads,
      });
      const layout = yield* first.steps.decide(decideInput("launch-1"));
      const alice = yield* first.identities.ensureIdentity("user-alice");
      if (options.createHome) core.homes = options.createHome("/home/" + alice.name);
      const settle = settleInput(
        "launch-1",
        `mend-layout probed\nmend-layout made ${alice.name}\nmend-layout ready\n`,
      );
      yield* first.steps.settlePrepare({
        layout,
        ...settle,
        fallback: {
          ...settle.fallback,
          ...(options.createdWith === undefined ? {} : { credentials: options.createdWith }),
          ...(options.createAsked === undefined ? {} : { asked: options.createAsked }),
        },
      });
      // A restart: a new engine over the same store, remembering nothing of the executor.
      const steps =
        options.prepared === false
          ? (yield* stepsWith("person", state, {
              platform: platformOf(core),
              execs,
              log,
              revoked,
              forks,
              grace: options.grace ?? Duration.zero,
              ...(options.execTakes === undefined ? {} : { execTakes: options.execTakes }),
              ...(options.selectedOnly === undefined ? {} : { selectedOnly: options.selectedOnly }),
              selectedOnlyReads,
            })).steps
          : first.steps;
      return yield* then({
        steps,
        repo: first.repo,
        identities: first.identities,
        execs,
        log,
        revoked,
        forks,
        state,
        selectedOnlyReads,
      });
    });

  const withPersonExecutor = <A, E>(...args: Parameters<typeof withPersonExecutorEffect<A, E>>) =>
    Effect.runPromise(withPersonExecutorEffect(...args));

  const start = (
    steps: ReturnType<typeof makeHarnessLayoutSteps>,
    accountId: string,
    harness = "claude",
    live: ReadonlyArray<string> = [],
  ) =>
    steps.processAs({
      workspace,
      launchId: "launch-1",
      accountId,
      sessionId: "sess-1",
      worktreeId: "wt-1",
      harness,
      live: Effect.succeed(new Set(live)),
    });

  const release = (
    steps: ReturnType<typeof makeHarnessLayoutSteps>,
    live: ReadonlyArray<string>,
    handle: Effect.Effect<WorkspaceRef> = Effect.succeed(workspace),
  ) =>
    steps.releaseIdle({
      workspaceId: workspace.id,
      workspace: handle,
      live: Effect.succeed(new Set(live)),
      launcher: Effect.succeed("user-alice"),
    });

  it("a join writes only the joiner's own logins, once, into their own home, and never touches the holder's", async () => {
    const core = coreCalls();
    const result = await withPersonExecutor(core, ({ steps, identities, execs }) =>
      Effect.gen(function* () {
        // The launcher's processes: their create-time home already holds their logins.
        yield* start(steps, "user-alice");
        const afterLauncher = [...core.calls];
        const maria = yield* identities.ensureIdentity("user-maria");
        const alice = yield* identities.ensureIdentity("user-alice");
        const started = yield* start(steps, "user-maria");
        // A second process of Maria's: her home already holds what it needs.
        yield* start(steps, "user-maria");
        return { afterLauncher, maria, alice, started, execs };
      }),
    );
    expect(result.afterLauncher).toEqual(["list"]);
    // Exactly one sealant call for the join, naming Maria and Maria's home, with her numeric owner,
    // and her own other agent login beside her Claude one.
    expect(core.posts).toEqual([
      {
        onBehalfOf: "user-maria",
        home: `/home/${result.maria.name}`,
        owner: { uid: result.maria.uid, gid: 40_000 },
        logins: { claude: true, codex: true, antigravity: true, github: true },
        partial: true,
      },
    ]);
    // Nothing anyone ran for Maria reads, names or writes Alice's home.
    const aliceHome = `/home/${result.alice.name}`;
    for (const exec of result.execs) expect(exec.script).not.toContain(aliceHome);
    expect(core.calls.some((call) => call.includes(aliceHome))).toBe(false);
    expect(result.started?.user.home).toBe(`/home/${result.maria.name}`);
    expect(JSON.stringify(result.started?.env)).not.toContain(aliceHome);
  });

  describe("what a person's placed logins spend (docs/adr/0018)", () => {
    it("takes the launcher's subscription receipt only from their own home and user", async () => {
      for (const source of ["launcher", "other home", "other user"] as const) {
        const core = coreCalls();
        const codex = { kind: "subscription", connectedAccountId: "work" } as const;
        const launched = await withPersonExecutor(
          core,
          ({ steps }) => start(steps, "user-alice", "codex"),
          {
            createHome: (home) => [
              {
                home: source === "other home" ? "/home/elsewhere" : home,
                onBehalfOf: source === "other user" ? "su-user-maria" : "su-user-alice",
                providers: ["codex"],
                placed: { codex },
              },
            ],
          },
        );
        expect(launched?.logins.codex).toEqual(source === "launcher" ? codex : undefined);
      }
    });

    it("a joiner's later start reads the key sealant placed at their first, with no second write", async () => {
      const core = coreCalls();
      core.placed = (onBehalfOf) =>
        onBehalfOf === "user-maria" ? { claude: keyIn("/home/maria") } : {};
      const result = await withPersonExecutor(core, ({ steps }) =>
        Effect.gen(function* () {
          const first = yield* start(steps, "user-maria");
          const second = yield* start(steps, "user-maria");
          const launcher = yield* start(steps, "user-alice");
          return { first, second, launcher };
        }),
      );
      expect(result.first?.logins.claude).toEqual(keyIn("/home/maria"));
      expect(result.second?.logins.claude).toEqual(keyIn("/home/maria"));
      expect(core.posts.filter((post) => post.onBehalfOf === "user-maria")).toHaveLength(1);
      // The launcher's create wrote a subscription: no key is known for their home.
      expect(result.launcher?.logins.claude).toBeUndefined();
    });

    it("after a restart, a running person's home keeps what sealant listed it spends", async () => {
      const core = coreCalls();
      const result = await withPersonExecutor(
        core,
        ({ steps, identities }) =>
          Effect.gen(function* () {
            const maria = yield* identities.ensureIdentity("user-maria");
            core.homes = [
              {
                home: `/home/${maria.name}`,
                onBehalfOf: "su-user-maria",
                providers: ["claude", "codex", "antigravity", "github"],
                placed: { claude: keyIn(`/home/${maria.name}`) },
              },
            ];
            yield* steps.reconcileLogins({
              workspace,
              launchId: "launch-1",
              launcher: "user-alice",
              live: Effect.succeed(new Set(["user-maria"])),
            });
            return { maria, started: yield* start(steps, "user-maria", "claude", ["user-maria"]) };
          }),
        { prepared: false },
      );
      expect(result.started?.logins.claude).toEqual(keyIn(`/home/${result.maria.name}`));
      expect(core.posts).toEqual([]);
    });

    it("a launcher whose create left their Claude key for a put asks for it at their first start, a shell's included", async () => {
      const core = coreCalls();
      core.placed = () => ({ claude: keyIn("/home/alice") });
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const state = makeHarnessLayoutsMemoryState();
          const { steps, identities } = yield* stepsWith("person", state, {
            platform: platformOf(core),
          });
          const layout = yield* steps.decide(decideInput("launch-1"));
          const alice = yield* identities.ensureIdentity("user-alice");
          const settle = settleInput(
            "launch-1",
            `mend-layout probed\nmend-layout made ${alice.name}\nmend-layout ready\n`,
          );
          yield* steps.settlePrepare({
            layout,
            ...settle,
            fallback: {
              ...settle.fallback,
              credentials: { codex: true, antigravity: true, github: true },
              asked: { claude: true, codex: true, antigravity: true, github: true },
              deferred: ["claude"],
            },
          });
          return yield* steps.processAs({
            workspace,
            launchId: "launch-1",
            accountId: "user-alice",
            sessionId: "sess-1",
            worktreeId: "wt-1",
            harness: "shell",
            live: Effect.succeed(new Set<string>()),
          });
        }),
      );
      expect(core.posts.map((post) => post.logins)).toEqual([{ claude: true }]);
      expect(result?.logins.claude).toEqual(keyIn("/home/alice"));
    });

    it("says pi's or opencode's ChatGPT login was left out, with the command that connects it", () => {
      expect(
        loginLeftOutWords({
          provider: "pi",
          reason: "connected-account-missing",
          message: "no pi account",
        }),
      ).toBe(
        "pi's ChatGPT login not written · no pi login is connected · mend connect pi adds one",
      );
      expect(
        loginLeftOutWords({
          provider: "opencode",
          reason: "connected-account-invalid",
          message: "reconnect",
        }),
      ).toBe(
        "opencode's ChatGPT login not written · your opencode login needs reconnecting · mend connect opencode",
      );
      expect(
        loginLeftOutWords({ provider: "codex", reason: "connected-account-missing", message: "" }),
      ).toBeNull();
    });
  });

  it("tells a joiner's home ready while their credential POST is pending; a later start answers at once", async () => {
    const core = coreCalls();
    const result = await withPersonExecutor(core, ({ steps }) =>
      Effect.gen(function* () {
        const postGate = yield* Deferred.make<void>();
        const postStarted = yield* Deferred.make<void>();
        core.postGate = postGate;
        core.postStarted = postStarted;
        const homeReady = yield* Deferred.make<PersonHome | null>();
        const request = {
          workspace,
          launchId: "launch-1",
          accountId: "user-maria",
          sessionId: "sess-1",
          worktreeId: "wt-1",
          harness: "claude",
          live: Effect.succeed(new Set<string>()),
        };
        const starting = yield* steps.processAs({ ...request, homeReady }).pipe(Effect.forkChild);
        yield* Deferred.await(postStarted);
        // The transport has entered POST and cannot answer until this test releases its gate.
        const first = yield* Deferred.await(homeReady);
        expect(first?.made).toBe(true);
        expect(starting.pollUnsafe()).toBeUndefined();
        expect(yield* Deferred.isDone(postGate)).toBe(false);
        yield* Deferred.succeed(postGate, undefined);
        yield* Fiber.join(starting);
        const secondReady = yield* Deferred.make<PersonHome | null>();
        yield* steps.processAs({ ...request, homeReady: secondReady });
        const second = yield* Deferred.await(secondReady);
        return { first, second };
      }).pipe(Effect.timeout("3 seconds")),
    );
    expect(result.first?.made).toBe(true);
    expect(result.first?.user.name).toBe(result.first?.identity.name);
    expect(result.second?.made).toBe(false);
    expect(result.second?.user).toEqual(result.first?.user);
    expect(core.posts.filter((post) => post.onBehalfOf === "user-maria")).toHaveLength(1);
  });

  it("decides a fresh worktree shared while the launcher's dotfiles cannot be applied as them, and asks only then", async () => {
    const asked: Array<string> = [];
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const withDotfiles = (has: boolean) => ({
          ...decideInput(`launch-${String(has)}`),
          launcherHasDotfiles: Effect.sync(() => {
            asked.push(String(has));
            return has;
          }),
        });
        const noVerb = platformOf(coreCalls(), { dotfilesUser: false });
        const { steps } = yield* stepsWith("person", makeHarnessLayoutsMemoryState(), {
          platform: noVerb,
        });
        const blocked = yield* steps.decide(withDotfiles(true));
        const free = yield* steps.decide({
          ...withDotfiles(false),
          worktreeId: WorktreeId.make("wt-2"),
        });
        const off = yield* stepsWith("shared", makeHarnessLayoutsMemoryState(), {
          platform: noVerb,
        });
        const flagOff = yield* off.steps.decide({
          ...withDotfiles(true),
          worktreeId: WorktreeId.make("wt-3"),
        });
        // sealant 0.39.0-next.703 applies them as the launcher (sealant#334): person, nothing asked.
        const verb = yield* stepsWith("person", makeHarnessLayoutsMemoryState());
        const applied = yield* verb.steps.decide({
          ...withDotfiles(true),
          worktreeId: WorktreeId.make("wt-4"),
        });
        return { blocked, free, flagOff, applied };
      }),
    );
    expect(result.blocked).toMatchObject({ layout: "shared", reason: DOTFILES_BLOCK_REASON });
    expect(result.free.layout).toBe("person");
    expect(result.flagOff.layout).toBe("shared");
    expect(result.applied.layout).toBe("person");
    // Read only where it decides something: never with the flag off, nor with the verb.
    expect(asked).toEqual(["true", "false"]);
  });

  it("leaves out a provider the joiner has not connected in the same one call, and does not ask again for it (sealant#337)", async () => {
    const core = coreCalls();
    core.answer = () => notConnected("github");
    await withPersonExecutor(core, ({ steps }) =>
      Effect.gen(function* () {
        yield* start(steps, "user-maria");
        yield* start(steps, "user-maria");
      }),
    );
    // One partial call: sealant wrote Claude and Codex and left GitHub out; no second
    // `github: null` call.
    expect(core.posts.map((post) => [post.logins, post.partial])).toEqual([
      [{ claude: true, codex: true, antigravity: true, github: true }, true],
    ]);
  });

  it("a pi or opencode join names its own login for sealant to write, in the same one call (sealant#823)", async () => {
    for (const harness of ["pi", "opencode"] as const) {
      const core = coreCalls();
      // Maria has connected no pi or opencode login: sealant leaves it out.
      core.answer = () => skipped(harness, "connected-account-missing");
      const result = await withPersonExecutor(core, ({ steps, execs }) =>
        Effect.gen(function* () {
          const started = yield* start(steps, "user-maria", harness);
          yield* start(steps, "user-maria", harness);
          return { started, execs };
        }),
      );
      expect(core.posts.map((post) => post.logins)).toEqual([
        { claude: true, codex: true, antigravity: true, github: true, [harness]: true },
      ]);
      // An open workbench: nothing it leaves out refuses it, and the line says what was left out.
      expect(result.started?.loginsLeftOut).toEqual([
        `${harness}'s ChatGPT login not written · no ${harness} login is connected · mend connect ${harness} adds one`,
      ]);
      // Mend writes no ChatGPT copy of its own into her home.
      expect(result.execs.some((exec) => exec.script.includes("openai"))).toBe(false);
    }
    expect(loginNeedOf("shell").optional).toEqual(["claude", "codex", "antigravity", "github"]);
  });

  it("the launcher's pi start asks sealant for pi's login only: the create wrote the rest", async () => {
    const core = coreCalls();
    await withPersonExecutor(core, ({ steps }) =>
      Effect.gen(function* () {
        yield* start(steps, "user-alice", "pi");
        yield* start(steps, "user-alice", "pi");
      }),
    );
    expect(core.posts.map((post) => [post.onBehalfOf, post.logins])).toEqual([
      ["user-alice", { pi: true }],
    ]);
  });

  describe("the same person's other agent login (amendment of 2026-10-10)", () => {
    it("a Claude or Codex session asks for its own agent's login, required, and the other one, optional", () => {
      expect(loginNeedOf("claude")).toEqual({
        required: ["claude"],
        optional: ["codex", "antigravity", "github"],
      });
      expect(loginNeedOf("codex")).toEqual({
        required: ["codex"],
        optional: ["claude", "antigravity", "github"],
      });
      // "Give my sessions only the selected agent's login": that agent's login and GitHub only.
      expect(loginNeedOf("claude", { selectedOnly: true })).toEqual({
        required: ["claude"],
        optional: ["github"],
      });
      expect(loginNeedOf("codex", { selectedOnly: true })).toEqual({
        required: ["codex"],
        optional: ["github"],
      });
      // An open workbench is not narrowed: it never had a selected agent.
      expect(loginNeedOf("shell", { selectedOnly: true })).toEqual(loginNeedOf("shell"));
      expect(loginNeedOf("pi", { selectedOnly: true })).toEqual(loginNeedOf("pi"));
    });

    it("a person's Claude session gets their Codex login in their own home, and without Codex connected it starts all the same, quietly", async () => {
      const withCodex = coreCalls();
      const connected = await withPersonExecutor(withCodex, ({ steps, identities }) =>
        Effect.gen(function* () {
          const started = yield* start(steps, "user-maria", "claude");
          return { started, maria: yield* identities.ensureIdentity("user-maria") };
        }),
      );
      expect(withCodex.posts).toEqual([
        {
          onBehalfOf: "user-maria",
          home: `/home/${connected.maria.name}`,
          owner: { uid: connected.maria.uid, gid: 40_000 },
          logins: { claude: true, codex: true, antigravity: true, github: true },
          partial: true,
        },
      ]);
      // sealant writes Codex's file there (`~/.codex/auth.json`), as her: her process runs with
      // that home.
      expect(connected.started?.user.home).toBe(`/home/${connected.maria.name}`);

      const withoutCodex = coreCalls();
      withoutCodex.answer = () => notConnected("codex");
      const started = await withPersonExecutor(withoutCodex, ({ steps }) =>
        Effect.gen(function* () {
          const first = yield* start(steps, "user-maria", "claude");
          // Her second process: Codex is known not connected, so sealant is not asked again.
          yield* start(steps, "user-maria", "claude");
          return first;
        }),
      );
      expect(started).not.toBeNull();
      expect(started?.loginsLeftOut).toEqual([]);
      expect(withoutCodex.posts).toHaveLength(1);
    });

    it("two people's sessions in one executor: each home gets its own person's logins only, whichever agent each runs", async () => {
      const core = coreCalls();
      const people = await withPersonExecutor(core, ({ steps, identities }) =>
        Effect.gen(function* () {
          // Alice launched with Claude; Bob joins with Codex, then a shell; Alice starts Codex.
          yield* start(steps, "user-alice", "claude");
          yield* start(steps, "user-bob", "codex");
          yield* start(steps, "user-bob", "shell");
          yield* start(steps, "user-alice", "codex");
          yield* steps.relogin({
            workspace,
            launchId: "launch-1",
            accountId: "user-alice",
            harness: "claude",
            live: Effect.succeed(new Set(["user-alice", "user-bob"])),
          });
          return {
            alice: yield* identities.ensureIdentity("user-alice"),
            bob: yield* identities.ensureIdentity("user-bob"),
          };
        }),
      );
      const homeOf: Readonly<Record<string, string>> = {
        "user-alice": `/home/${people.alice.name}`,
        "user-bob": `/home/${people.bob.name}`,
      };
      // Every write into a home names that home's person, and only theirs.
      expect(core.posts.length).toBeGreaterThan(0);
      for (const post of core.posts) expect(post.home).toBe(homeOf[post.onBehalfOf]);
      expect(core.posts.map((post) => [post.onBehalfOf, post.logins])).toEqual([
        // Bob's join: his Codex, and his own Claude and GitHub.
        ["user-bob", { codex: true, claude: true, antigravity: true, github: true }],
        // Alice's re-POST after a refused turn: what her home holds, her create's.
        ["user-alice", { claude: true, codex: true, antigravity: true, github: true }],
      ]);
      expect(
        core.posts.some(
          (post) => post.onBehalfOf === "user-bob" && post.home === homeOf["user-alice"],
        ),
      ).toBe(false);
    });

    it("a person who chose their selected agent's login only gets that one and GitHub; the choice is read for their own process only", async () => {
      const core = coreCalls();
      const reads = await withPersonExecutor(
        core,
        ({ steps, selectedOnlyReads }) =>
          Effect.gen(function* () {
            yield* start(steps, "user-maria", "claude");
            yield* start(steps, "user-bob", "codex");
            // A shell is an open workbench: her choice does not narrow it.
            yield* start(steps, "user-maria", "shell");
            return selectedOnlyReads;
          }),
        { selectedOnly: new Set(["user-maria"]) },
      );
      expect(core.posts.map((post) => [post.onBehalfOf, post.logins])).toEqual([
        ["user-maria", { claude: true, github: true }],
        ["user-bob", { codex: true, claude: true, antigravity: true, github: true }],
        ["user-maria", { codex: true, antigravity: true }],
      ]);
      expect(reads).toEqual(["user-maria", "user-bob"]);
    });

    it("a create that went without the launcher's Codex records it not connected: their first Claude process asks sealant for nothing", async () => {
      const core = coreCalls();
      await withPersonExecutor(
        core,
        ({ steps }) =>
          Effect.gen(function* () {
            yield* start(steps, "user-alice", "claude");
            yield* start(steps, "user-alice", "claude");
          }),
        {
          createAsked: { claude: true, codex: true, antigravity: true, github: true },
          createdWith: { claude: true, github: true },
        },
      );
      expect(core.posts).toEqual([]);
    });
  });

  it("refuses a join whose harness login is not connected or needs reconnecting, by sealant's reason, and revokes the token minted for it", async () => {
    for (const [failure, words] of [
      [
        notConnected("claude"),
        "Connect Claude to start a session here. Connect it in Settings → Connected accounts, or run mend connect claude.",
      ],
      [
        needsReconnect("claude"),
        "Your Claude login needs reconnecting. Reconnect Claude to start a session here. Connect it in Settings → Connected accounts, or run mend connect claude.",
      ],
      [
        skipped("claude", "login-file-unusable"),
        "Your Claude login could not be written into your home in this workspace: its file there is not a plain file of yours. Start a new worktree, or remove the file.",
      ],
    ] as const) {
      const core = coreCalls();
      core.answer = () => failure;
      const result = await withPersonExecutor(core, ({ steps, log, execs }) =>
        Effect.gen(function* () {
          const refused = yield* start(steps, "user-maria").pipe(Effect.flip);
          const releasable = steps.holdsReleasable(workspace.id);
          // Once connected, her next start makes her again: a new token, her logins written.
          core.answer = () => null;
          const homes = execs.length;
          yield* start(steps, "user-maria");
          return { refused, log: [...log], releasable, again: execs.length - homes };
        }),
      );
      expect(result.refused.message).toBe(words);
      expect(words).toBe(loginRefusal("claude", failure[0]?.reason ?? "connected-account-missing"));
      // Her user and home were made beside the POST; the token minted for her is revoked.
      expect(result.log.filter((line) => line.startsWith("revoke:"))).toEqual([
        "revoke:user-maria",
      ]);
      // The one partial call wrote her GitHub login: recorded, so the release after a refused
      // start reaches it.
      expect(result.releasable).toBe(true);
      expect(result.again).toBe(1);
      expect(core.posts.every((post) => post.partial)).toBe(true);
      expect(core.calls.filter((call) => call.startsWith("post:user-alice"))).toEqual([]);
    }
  });

  it("a first steer by a person with no process in the executor yet writes their logins only once their user and home are confirmed", async () => {
    const core = coreCalls();
    const result = await withPersonExecutor(
      core,
      ({ steps, identities, log, execs }) =>
        Effect.gen(function* () {
          const maria = yield* identities.ensureIdentity("user-maria");
          const before = log.length;
          // As sealant's write did on the box: run beside the exec still making her, it exits 1.
          core.answer = () =>
            log.slice(before).includes("exec-done:root")
              ? null
              : unconfirmed(`/home/${maria.name}`);
          const started = yield* start(steps, "user-maria");
          return { maria, started, steps: log.slice(before), execs };
        }),
      { execTakes: Duration.millis(50) },
    );
    // Her home exec ran to its end first, then exactly one write, which sealant confirmed.
    expect(result.steps.filter((line) => !line.startsWith("mint:"))).toEqual([
      "exec:root",
      "exec-done:root",
    ]);
    expect(core.posts).toHaveLength(1);
    expect(core.calls).toEqual(["list", `post:user-maria:/home/${result.maria.name}`]);
    expect(result.execs.at(-1)?.script).toContain(`mend_person ${result.maria.name}`);
    expect(result.started?.user.name).toBe(result.maria.name);
  });

  it("a write that fails without refusing a login is asked once more after her home is ensured, then refused with words, never anyone else's", async () => {
    for (const [answers, posts, refusedWith] of [
      // Once: ensured again, asked again, and the start goes on.
      [["unconfirmed", "write"], 2, null],
      // A home not usable yet: likewise.
      [["home-unusable", "write"], 2, null],
      // Twice: refused, after exactly one more ask.
      [["unconfirmed", "unconfirmed"], 2, "Asked twice; nothing was started for"],
    ] as const) {
      const core = coreCalls();
      const result = await withPersonExecutor(core, ({ steps, identities, log, execs }) =>
        Effect.gen(function* () {
          const maria = yield* identities.ensureIdentity("user-maria");
          core.answer = (index) => {
            const answer = answers[index];
            return answer === "unconfirmed"
              ? unconfirmed(`/home/${maria.name}`)
              : answer === "home-unusable"
                ? new SealantPlatformError({
                    code: "home-unusable",
                    status: 409,
                    message: "home is not a directory yet",
                    cause: null,
                  })
                : null;
          };
          const before = execs.length;
          const outcome = yield* start(steps, "user-maria").pipe(Effect.result);
          return {
            maria,
            outcome,
            homeExecs: execs.slice(before).map((exec) => exec.script),
            log: [...log],
          };
        }),
      );
      expect(core.posts).toHaveLength(posts);
      // Every write was hers, into her home: never the launcher's.
      expect(core.calls).toEqual([
        "list",
        ...Array.from({ length: posts }, () => `post:user-maria:/home/${result.maria.name}`),
      ]);
      // Her first exec (with her pickup), then the ensure before the second write (without).
      expect(result.homeExecs).toHaveLength(2);
      expect(result.homeExecs[1]).toContain(`mend_person ${result.maria.name}`);
      expect(result.homeExecs[0]).toContain("t".repeat(43));
      // The ensure touches nothing in her home while her deliveries may run there (R1 of mend#619).
      expect(result.homeExecs[1]).toBe(
        personHomeEnsureScript(result.maria, { harnessHome: "/workspace/harness-home" }),
      );
      if (refusedWith === null) {
        expect(result.outcome._tag).toBe("Success");
        continue;
      }
      if (result.outcome._tag !== "Failure") return expect.fail("the start was not refused");
      expect(result.outcome.failure).toMatchObject({
        _tag: "LaunchStepFailedError",
        reason: "login-not-written",
      });
      expect(result.outcome.failure.message).toContain(
        `${result.maria.name}'s logins could not be written into this workspace`,
      );
      expect(result.outcome.failure.message).toContain(`${refusedWith} ${result.maria.name}.`);
      // The token minted for her start goes with it.
      expect(result.log.filter((line) => line.startsWith("revoke:"))).toEqual([
        "revoke:user-maria",
      ]);
    }
  });

  it("releases a person's logins once nothing of theirs runs: sealant's files, ChatGPT logins included, and their token", async () => {
    const core = coreCalls();
    const result = await withPersonExecutor(core, ({ steps, identities, revoked, execs, forks }) =>
      Effect.gen(function* () {
        yield* start(steps, "user-maria");
        const maria = yield* identities.ensureIdentity("user-maria");
        const releasable = steps.holdsReleasable(workspace.id);
        yield* release(steps, ["user-alice"]);
        for (const fork of forks.splice(0)) yield* fork;
        const afterRelease = steps.holdsReleasable(workspace.id);
        const homeExecs = execs.length;
        yield* start(steps, "user-maria");
        return {
          maria,
          releasable,
          afterRelease,
          revoked,
          execs,
          rehomed: execs.length - homeExecs,
        };
      }),
    );
    expect(result.releasable).toBe(true);
    expect(result.afterRelease).toBe(false);
    expect(core.calls.filter((call) => call.startsWith("delete:"))).toEqual([
      `delete:/home/${result.maria.name}`,
    ]);
    // sealant's release removes pi's and opencode's ChatGPT logins with the rest (sealant#336):
    // Mend runs nothing of its own in her home for it.
    expect(result.execs.some((exec) => exec.script.startsWith("node -e"))).toBe(false);
    expect(result.revoked.map((entry) => entry.accountId)).toEqual(["user-maria"]);
    // Her next start makes her again (a new token) and writes her logins again.
    expect(result.rehomed).toBe(1);
    expect(core.posts.filter((post) => post.onBehalfOf === "user-maria")).toHaveLength(2);
  });

  effectIt.effect.each([
    { mode: "transient", failures: 1, attempts: 2 },
    { mode: "exhausted", failures: 5, attempts: 5 },
  ])(
    "observes the $mode credential DELETE policy and the next idle check/start",
    ({ mode, failures, attempts }) => {
      const core = coreCalls();
      const warnings: Array<string> = [];
      let heldExternalCredentials = true;
      let deletes = 0;
      return withPersonExecutorEffect(core, ({ steps, identities, revoked, execs, log }) =>
        Effect.gen(function* () {
          const entered = yield* Deferred.make<void>();
          core.deleteResult = () =>
            Effect.gen(function* () {
              deletes++;
              yield* Deferred.succeed(entered, undefined);
              if (deletes <= failures)
                return yield* new SealantPlatformError({
                  code: "control_plane_unavailable",
                  status: 503,
                  message: "owned credential DELETE unavailable",
                  cause: null,
                });
              heldExternalCredentials = false;
            });
          yield* start(steps, "user-maria");
          const maria = yield* identities.ensureIdentity("user-maria");
          expect(steps.holdsReleasable(workspace.id)).toBe(true);
          const releasing = yield* release(steps, ["user-alice"]).pipe(Effect.forkChild);
          yield* Deferred.await(entered);
          expect(revoked).toEqual([]);
          yield* TestClock.adjust("3 seconds");
          yield* Fiber.join(releasing);
          expect(core.calls.filter((call) => call.startsWith("delete:"))).toEqual(
            Array(attempts).fill(`delete:/home/${maria.name}`),
          );
          expect(heldExternalCredentials).toBe(mode === "exhausted");
          expect(revoked).toEqual([{ accountId: "user-maria", issuedBefore: 0 }]);
          expect(steps.holdsReleasable(workspace.id)).toBe(false);
          const failedWarnings = warnings.filter((line) =>
            line.includes("logins were not released"),
          );
          expect(failedWarnings).toEqual(
            mode === "exhausted"
              ? [
                  "Warn: session engine: a person's logins were not released; they go with the executor",
                ]
              : [],
          );
          expect(warnings.filter((line) => line.includes("logins released"))).toEqual(
            mode === "transient"
              ? ["Info: session engine: a person's logins released · observed"]
              : [],
          );
          // Current bounded fallback forgets the idle home even if sealant could not delete it.
          // This records existing behavior, not a guarantee that external credentials disappeared.
          yield* release(steps, ["user-alice"]);
          expect(deletes).toBe(attempts);
          const beforeStart = execs.length;
          yield* start(steps, "user-maria");
          expect(execs.length - beforeStart).toBe(1);
          expect(core.posts.filter((post) => post.onBehalfOf === "user-maria")).toHaveLength(2);
          expect(log.filter((line) => line.startsWith("mint:user-maria"))).toHaveLength(2);
          expect(revoked).toHaveLength(1);
        }).pipe(
          Effect.scoped,
          Effect.provide(
            Logger.layer([
              Logger.make((entry) => warnings.push(`${entry.logLevel}: ${String(entry.message)}`)),
            ]),
          ),
        ),
      );
    },
  );

  it("race: a start while a release waits for the workspace handle keeps its logins and token (review of mend#564, P2-1 B)", async () => {
    const core = coreCalls();
    const result = await withPersonExecutor(
      core,
      ({ steps, log }) =>
        Effect.gen(function* () {
          yield* start(steps, "user-maria");
          const handleGate = yield* Deferred.make<void>();
          const releasing = yield* release(
            steps,
            [],
            Deferred.await(handleGate).pipe(Effect.as(workspace)),
          ).pipe(Effect.forkChild);
          yield* Effect.yieldNow;
          // Maria starts again while the release waits for its handle.
          const started = yield* start(steps, "user-maria");
          yield* Deferred.succeed(handleGate, undefined);
          yield* Fiber.join(releasing);
          return { started: started?.user.name ?? null, log };
        }),
      { grace: Duration.minutes(1) },
    );
    expect(result.started).not.toBeNull();
    expect(core.calls.filter((call) => call.startsWith("delete:"))).toEqual([]);
    expect(result.log.filter((line) => line.startsWith("revoke:"))).toEqual([]);
  });

  effectIt.effect(
    "race: a start while a release's DELETE is in flight waits for it, then gets a new token the release never revokes (review of mend#564, P2-1 A)",
    () =>
      Effect.gen(function* () {
        const core = coreCalls();
        const result = yield* withPersonExecutorEffect(core, ({ steps, log, revoked }) =>
          Effect.gen(function* () {
            yield* start(steps, "user-maria");
            core.deleteGate = yield* Deferred.make<void>();
            const gate = core.deleteGate;
            const releasing = yield* release(steps, []).pipe(Effect.forkChild);
            // Wait until the DELETE is in flight.
            while (!core.calls.some((call) => call.startsWith("delete:"))) yield* Effect.yieldNow;
            const starting = yield* start(steps, "user-maria").pipe(Effect.forkChild);
            yield* TestClock.adjust(Duration.millis(5));
            const postsWhileDeleting = core.posts.length;
            yield* Deferred.succeed(gate, undefined);
            yield* Fiber.join(releasing);
            yield* Fiber.join(starting);
            return { log, revoked, postsWhileDeleting };
          }),
        );
        // The start waited: nothing of it ran while the DELETE was in flight.
        expect(result.postsWhileDeleting).toBe(1);
        const order = result.log.map((line) => line.replace(/@\d+$/, ""));
        const revokedAt = order.indexOf("revoke:user-maria");
        const mintedAgain = order.lastIndexOf("mint:user-maria");
        expect(revokedAt).toBeGreaterThan(-1);
        expect(mintedAgain).toBeGreaterThan(revokedAt);
        // The release revokes only what was minted before it began.
        const minted = Number(
          result.log.findLast((line) => line.startsWith("mint:"))?.split("@")[1],
        );
        expect(result.revoked[0]?.issuedBefore ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(
          minted,
        );
        expect(core.posts.filter((post) => post.onBehalfOf === "user-maria")).toHaveLength(2);
      }),
  );

  it("keeps a person's logins through the grace after a start, and checks again once it has passed", async () => {
    const core = coreCalls();
    const scheduled = await withPersonExecutor(
      core,
      ({ steps, forks }) =>
        Effect.gen(function* () {
          yield* start(steps, "user-maria");
          yield* release(steps, []);
          return forks;
        }),
      { grace: Duration.minutes(1) },
    );
    expect(core.calls.filter((call) => call.startsWith("delete:"))).toEqual([]);
    // One fork is the worktree repair of Maria's join; the other the later check.
    expect(scheduled.length).toBe(2);
  });

  it("after a restart, the launcher's create-time home stays pinned even when their process starts first (review of mend#564, P2-2)", async () => {
    const core = coreCalls();
    await withPersonExecutor(
      core,
      ({ steps }) =>
        Effect.gen(function* () {
          // Remembering nothing, Mend writes Alice's logins into her home again: still hers.
          yield* start(steps, "user-alice");
          yield* release(steps, []);
        }),
      { prepared: false },
    );
    expect(core.calls.filter((call) => call.startsWith("delete:"))).toEqual([]);
  });

  it("writes a person's logins again once after an authentication failure, not again within a minute, and never into an idle person's home", async () => {
    const core = coreCalls();
    const releasable = await withPersonExecutor(core, ({ steps }) =>
      Effect.gen(function* () {
        yield* steps.relogin({
          workspace,
          launchId: "launch-1",
          accountId: "user-maria",
          harness: "claude",
          live: Effect.succeed(new Set(["user-alice"])),
        });
        for (let i = 0; i < 3; i++) {
          yield* steps.relogin({
            workspace,
            launchId: "launch-1",
            accountId: "user-alice",
            harness: "claude",
            live: Effect.succeed(new Set(["user-alice"])),
          });
        }
        return steps.holdsReleasable(workspace.id);
      }),
    );
    // Every login her home holds, her other agent's included: a refusal does not say which.
    expect(core.posts.map((post) => [post.onBehalfOf, post.logins])).toEqual([
      ["user-alice", { claude: true, codex: true, antigravity: true, github: true }],
    ]);
    expect(releasable).toBe(false);
  });

  it("records a re-POST, so a release reaches it", async () => {
    const core = coreCalls();
    const releasable = await withPersonExecutor(core, ({ steps }) =>
      Effect.gen(function* () {
        yield* steps.relogin({
          workspace,
          launchId: "launch-1",
          accountId: "user-maria",
          harness: "claude",
          live: Effect.succeed(new Set(["user-maria"])),
        });
        return steps.holdsReleasable(workspace.id);
      }),
    );
    expect(releasable).toBe(true);
  });

  it("at startup, lists sealant's homes first and releases only the one whose person runs nothing, not one held for a start since", async () => {
    const core = coreCalls();
    const result = await withPersonExecutor(
      core,
      ({ steps, identities }) =>
        Effect.gen(function* () {
          const alice = yield* identities.ensureIdentity("user-alice");
          const maria = yield* identities.ensureIdentity("user-maria");
          const bob = yield* identities.ensureIdentity("user-bob");
          core.homes = [
            { home: `/home/${alice.name}`, onBehalfOf: "su-user-alice", providers: ["claude"] },
            {
              home: `/home/${maria.name}`,
              onBehalfOf: "su-user-maria",
              providers: ["claude", "codex", "antigravity", "github"],
            },
            { home: `/home/${bob.name}`, onBehalfOf: "su-user-bob", providers: ["codex"] },
          ];
          // Bob's first process since the restart: Mend holds his home now.
          yield* start(steps, "user-bob", "codex");
          const order: Array<string> = [];
          yield* steps.reconcileLogins({
            workspace,
            launchId: "launch-1",
            launcher: "user-alice",
            // Read after the list; a snapshot that predates Bob's row.
            live: Effect.sync(() => {
              order.push(`live after ${core.calls.at(-1) ?? ""}`);
              return new Set(["user-maria"]);
            }),
          });
          const callsAfterReconcile = core.calls.length;
          yield* start(steps, "user-maria");
          yield* release(steps, ["user-maria", "user-bob"]);
          return { callsAfterReconcile, order, maria, bob };
        }),
      { prepared: false },
    );
    expect(result.order).toEqual(["live after list"]);
    // Nothing released: Alice's is pinned, Maria is live, Bob's is held for his start.
    expect(core.calls.filter((call) => call.startsWith("delete:"))).toEqual([]);
    // Maria's next process: her home holds what it needs, so no POST for her.
    expect(core.posts.filter((post) => post.onBehalfOf === "user-maria")).toHaveLength(0);
  });

  it("at startup, releases a home sealant holds for anyone but its person, never adopting it (review of mend#564, P3-2)", async () => {
    const core = coreCalls();
    const marias = await withPersonExecutor(
      core,
      ({ steps, identities }) =>
        Effect.gen(function* () {
          const maria = yield* identities.ensureIdentity("user-maria");
          core.homes = [
            { home: `/home/${maria.name}`, onBehalfOf: "su-user-alice", providers: ["claude"] },
          ];
          yield* steps.reconcileLogins({
            workspace,
            launchId: "launch-1",
            launcher: "user-alice",
            live: Effect.succeed(new Set(["user-maria"])),
          });
          yield* start(steps, "user-maria");
          return maria;
        }),
      { prepared: false },
    );
    expect(core.calls.filter((call) => call.startsWith("delete:"))).toEqual([
      `delete:/home/${marias.name}`,
    ]);
    // Her own logins are written for her start.
    expect(core.posts.map((post) => post.onBehalfOf)).toEqual(["user-maria"]);
  });

  it("refuses a process whose launch Mend cannot name in a person worktree, never running it as root", async () => {
    const result = await withPersonExecutor(coreCalls(), ({ steps, state }) =>
      Effect.gen(function* () {
        state.worktrees.set(WorktreeId.make("wt-1"), { layout: "person", requested: null });
        return yield* steps
          .processAs({
            workspace,
            launchId: null,
            accountId: "user-alice",
            sessionId: "sess-1",
            worktreeId: "wt-1",
            harness: "shell",
            live: Effect.succeed(new Set<string>()),
          })
          .pipe(Effect.flip);
      }),
    );
    expect(result.message).toBe(UNKNOWN_LAUNCH_REFUSAL);
  });

  it("after a restart, a refused start of a person who still runs something here revokes and rewrites nothing of theirs (review 2 of mend#564, P2)", async () => {
    for (const reconciled of [true, false]) {
      const core = coreCalls();
      const result = await withPersonExecutor(
        core,
        ({ steps, identities, log, execs }) =>
          Effect.gen(function* () {
            const maria = yield* identities.ensureIdentity("user-maria");
            // sealant still holds Maria's Claude login: her Claude agent runs, with its token.
            core.homes = [
              {
                home: `/home/${maria.name}`,
                onBehalfOf: "su-user-maria",
                providers: ["claude", "github"],
              },
            ];
            if (reconciled) {
              yield* steps.reconcileLogins({
                workspace,
                launchId: "launch-1",
                launcher: "user-alice",
                live: Effect.succeed(new Set(["user-maria"])),
              });
            }
            // She starts a Codex session with no Codex connected.
            core.answer = () => notConnected("codex");
            const refused = yield* start(steps, "user-maria", "codex", ["user-maria"]).pipe(
              Effect.flip,
            );
            return { refused: refused.message, log: [...log], homeExecs: execs.length };
          }),
        { prepared: false },
      );
      expect(result.refused).toBe(
        "Connect Codex to start a session here. Connect it in Settings → Connected accounts, or run mend connect codex.",
      );
      // Her running processes' token stays good.
      expect(result.log.filter((line) => line.startsWith("revoke:"))).toEqual([]);
      // Adopted at startup, she is known to be made: no home exec rewrites her token file.
      if (reconciled) expect(result.homeExecs).toBe(0);
    }
  });

  it("at startup, leaves a home a refused start recorded, and the release after that start looks again after the grace", async () => {
    const core = coreCalls();
    const checks = await withPersonExecutor(
      core,
      ({ steps, identities, forks }) =>
        Effect.gen(function* () {
          const maria = yield* identities.ensureIdentity("user-maria");
          core.homes = [
            { home: `/home/${maria.name}`, onBehalfOf: "su-user-maria", providers: ["github"] },
          ];
          // A refused start of hers: the partial call wrote her GitHub login, recorded.
          core.answer = () => notConnected("claude");
          yield* start(steps, "user-maria").pipe(Effect.ignore);
          const before = forks.length;
          yield* steps.reconcileLogins({
            workspace,
            launchId: "launch-1",
            launcher: "user-alice",
            live: Effect.succeed(new Set<string>()),
          });
          const byReconcile = forks.length - before;
          // The engine releases after a refused start: inside the grace, it looks again later.
          yield* release(steps, []);
          return { byReconcile, byRelease: forks.length - before - byReconcile };
        }),
      { grace: Duration.minutes(1), prepared: false },
    );
    expect(core.calls.filter((call) => call.startsWith("delete:"))).toEqual([]);
    expect(checks).toEqual({ byReconcile: 0, byRelease: 1 });
  });

  it("at startup, a home of someone idle is released whole: sealant's files and their token, and nothing run in it", async () => {
    const core = coreCalls();
    const result = await withPersonExecutor(
      core,
      ({ steps, identities, log, execs }) =>
        Effect.gen(function* () {
          const maria = yield* identities.ensureIdentity("user-maria");
          core.homes = [
            { home: `/home/${maria.name}`, onBehalfOf: "su-user-maria", providers: ["claude"] },
          ];
          yield* steps.reconcileLogins({
            workspace,
            launchId: "launch-1",
            launcher: "user-alice",
            live: Effect.succeed(new Set<string>()),
          });
          return { maria, log, execs };
        }),
      { prepared: false },
    );
    expect(core.calls).toEqual(["list", "list", `delete:/home/${result.maria.name}`]);
    expect(result.execs).toEqual([]);
    expect(result.log.filter((line) => line.startsWith("revoke:"))).toEqual(["revoke:user-maria"]);
  });

  it("at startup, a home holding someone else's login is released, and its live person keeps their own token", async () => {
    const core = coreCalls();
    const tokens = await withPersonExecutor(
      core,
      ({ steps, identities, log }) =>
        Effect.gen(function* () {
          const maria = yield* identities.ensureIdentity("user-maria");
          core.homes = [
            { home: `/home/${maria.name}`, onBehalfOf: "su-user-alice", providers: ["claude"] },
          ];
          yield* steps.reconcileLogins({
            workspace,
            launchId: "launch-1",
            launcher: "user-alice",
            live: Effect.succeed(new Set(["user-maria"])),
          });
          return log;
        }),
      { prepared: false },
    );
    expect(core.calls.filter((call) => call.startsWith("delete:"))).toHaveLength(1);
    expect(tokens.filter((line) => line.startsWith("revoke:"))).toEqual([]);
  });

  it("a start interrupted mid-write records the home for a release, and revokes the token minted for it", async () => {
    const core = coreCalls();
    const result = await withPersonExecutor(core, ({ steps, log }) =>
      Effect.gen(function* () {
        core.postGate = yield* Deferred.make<void>();
        const writing = yield* start(steps, "user-maria").pipe(Effect.forkChild);
        while (!core.calls.some((call) => call.startsWith("post:user-maria"))) {
          yield* Effect.yieldNow;
        }
        yield* Fiber.interrupt(writing);
        return { releasable: steps.holdsReleasable(workspace.id), log };
      }),
    );
    expect(result.releasable).toBe(true);
    expect(result.log.filter((line) => line.startsWith("revoke:"))).toEqual(["revoke:user-maria"]);
  });

  it("a person prediction prepare finds wrong writes the launcher's logins to /root and says their dotfiles have no way there (sealant#334)", async () => {
    const core = coreCalls();
    let applied = 0;
    const platform = Layer.effect(
      PersonLayoutPlatform,
      Effect.map(PersonLayoutPlatform, (inner) => ({
        ...inner,
        applyDotfiles: (on: WorkspaceRef, input: Parameters<typeof inner.applyDotfiles>[1]) => {
          applied++;
          return inner.applyDotfiles(on, input);
        },
      })),
    ).pipe(Layer.provide(platformOf(core)));
    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const { steps, identities } = yield* stepsWith("person", makeHarnessLayoutsMemoryState(), {
          platform,
        });
        const layout = yield* steps.decide(decideInput("launch-wrong"));
        const alice = yield* identities.ensureIdentity("user-alice");
        const settled = yield* steps.settlePrepare({
          layout,
          ...settleInput("launch-wrong", "mend-layout probed\nmend-layout missing no sudo\n"),
          fallback: {
            credentials: { claude: true, github: true },
            dotfiles: [{ data: "eA==", manager: "copy", bootstrap: true }],
          },
        });
        return { settled, alice, layout: yield* steps.layoutOfLaunch("launch-wrong") };
      }),
    );
    expect(outcome.settled).toEqual({
      layout: "shared",
      fallback:
        "this image cannot run per-person users (no sudo), so this workspace takes one person",
      dotfilesNotApplied: DOTFILES_NOT_TO_ROOT,
    });
    expect(outcome.layout).toBe("shared");
    // The create-time home released, the logins at /root (a partial put), no apply as root.
    // The launcher's SSH sessions go back to root off the launch path (a fork nothing awaits).
    expect(core.calls).toEqual([`delete:/home/${outcome.alice.name}`, "post:user-alice:/root"]);
    expect(core.posts.map((post) => [post.logins, post.partial])).toEqual([
      [{ claude: true, github: true }, true],
    ]);
    expect(applied).toBe(0);
  });

  it("writes the /root fallback's logins in one partial put, refusing only for what the harness needs (review of mend#569, P3-6)", async () => {
    const settle = (harness: string | null, answer: ReadonlyArray<LoginSkip>) => {
      const core = coreCalls();
      core.answer = () => answer;
      return Effect.runPromise(
        Effect.gen(function* () {
          const { steps } = yield* stepsWith("person", makeHarnessLayoutsMemoryState(), {
            platform: platformOf(core),
          });
          const layout = yield* steps.decide(decideInput("launch-wrong"));
          const base = settleInput(
            "launch-wrong",
            "mend-layout probed\nmend-layout missing no sudo\n",
          );
          return yield* steps
            .settlePrepare({ layout, ...base, fallback: { ...base.fallback, harness } })
            .pipe(Effect.result);
        }),
      );
    };
    // GitHub disconnected since the create: left out, and the Claude launch goes on.
    const optional = await settle("claude", notConnected("github"));
    expect(optional._tag).toBe("Success");
    // The harness's own provider left out: refused, in Mend's words, by sealant's reason.
    const required = await settle("claude", needsReconnect("claude"));
    expect(required._tag === "Failure" ? required.failure.message : null).toBe(
      loginRefusal("claude", "connected-account-invalid"),
    );
    // A harness Mend cannot name: every provider the create named is needed.
    const unknown = await settle(null, notConnected("github"));
    expect(unknown._tag === "Failure" ? unknown.failure.message : null).toBe(
      loginRefusal("github", "connected-account-missing"),
    );
  });

  it("reads a refused account from sealant's stable reason and provider, never from its words (sealant#335)", () => {
    expect(
      refusedOf({
        code: "connected-account-missing",
        status: 404,
        provider: "github",
        message: "?",
      }),
    ).toEqual({ provider: "github", reason: "connected-account-missing" });
    expect(
      refusedOf({
        code: "connected-account-unsupported",
        status: 409,
        provider: "codex",
        message: "",
      }),
    ).toEqual({ provider: "codex", reason: "connected-account-unsupported" });
    // sealant's old words with no stable code are not a refusal any more, nor a code with no provider.
    expect(
      refusedOf({
        code: "WorkspaceNotFoundError",
        status: 404,
        message: 'No claude connected account matches "default".',
      }),
    ).toBeNull();
    expect(refusedOf({ code: "connected-account-invalid", status: 409, message: "" })).toBeNull();
    expect(
      refusedOf({ code: "home-held", status: 409, provider: "claude", message: "" }),
    ).toBeNull();
  });

  it("maps a person launch refused for its owner map to Mend's words by sealant's code, and records the image's answer (sealant#333)", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const state = makeHarnessLayoutsMemoryState();
        const { steps } = yield* stepsWith("person", state);
        const layout = yield* steps.decide(decideInput("launch-fresh"));
        const unsupported = coreRefused("owner-map-unsupported");
        const fresh = yield* steps.refusedOwnerMap({
          layout,
          launchId: "launch-fresh",
          error: unsupported,
        });
        const freshLayout = yield* steps.layoutOfLaunch("launch-fresh");
        const afterFresh = [...state.capabilities.values()].map(({ missing, confirmed }) => ({
          missing,
          confirmed,
        }));
        // A worktree already person: decision 14's words, and it stays person.
        state.worktrees.set(WorktreeId.make("wt-1"), { layout: "person", requested: null });
        const sticky = yield* steps
          .decide(decideInput("launch-sticky"))
          .pipe(Effect.catch(() => Effect.succeed(layout)));
        const unverified = yield* steps.refusedOwnerMap({
          layout: sticky.layout === "person" ? { ...sticky, onMissing: "refuse" } : layout,
          launchId: "launch-sticky",
          error: coreRefused("owner-map-unverified"),
        });
        const afterUnverified = [...state.capabilities.values()].map(({ missing, confirmed }) => ({
          missing,
          confirmed,
        }));
        const oldKubernetesWords = yield* steps.refusedOwnerMap({
          layout,
          launchId: "launch-kubernetes",
          error: new SealantPlatformError({
            code: "unsupported-runtime-requirement",
            status: 422,
            message:
              "An owner map (a per-person executor) is not available on Kubernetes: workspace Pods run with allowPrivilegeEscalation: false, so the kubelet sets no-new-privileges and no person's sudo could work.",
            cause: null,
          }),
        });
        const other = yield* steps.refusedOwnerMap({
          layout,
          launchId: "launch-other",
          error: new SealantPlatformError({
            code: "control_plane_unavailable",
            status: 503,
            message: "the control plane did not answer",
            cause: null,
          }),
        });
        return {
          fresh: fresh?.message ?? null,
          freshLayout,
          unverified: unverified?.message ?? null,
          oldKubernetesWords,
          other,
          capabilities: afterFresh,
          afterUnverified,
          worktree: state.worktrees.get(WorktreeId.make("wt-1"))?.layout ?? null,
        };
      }),
    );
    expect(result.fresh).toBe(
      "This workspace cannot run per-person users (its sealantd does not restore files per person), so nothing was started. The next launch here runs as one person.",
    );
    expect(result.freshLayout).toBe("shared");
    expect(result.unverified).toBe(UNCHECKED_IMAGE_REFUSAL);
    expect(result.oldKubernetesWords).toBeNull();
    expect(result.other).toBeNull();
    expect(result.capabilities).toEqual([
      { missing: ["its sealantd does not restore files per person"], confirmed: true },
    ]);
    expect(result.afterUnverified).toEqual(result.capabilities);
    expect(result.worktree).toBe("person");
  });
});

/** Runs `body` over the memory token store (`homeForWrite`'s tests). */
const run = <A, E>(body: Effect.Effect<A, E, SessionChannelTokensRepo>) =>
  Effect.runPromise(body.pipe(Effect.provide(SessionChannelTokensRepo.layerMemory)));

/**
 * A one-off write's home and token (mend#615 review 2, findings 615-r2-2 and 615-r2-3): each write's
 * own token, minted when the root exec redeems its ticket (here, by the exec itself) through the real
 * write-token bookkeeping over the memory token store, revoked when its scope closes on any path.
 */
describe("homeForWrite", () => {
  /** The steps of a person executor whose execs, token tickets and their ends the test answers. */
  const tokenSteps = (answers: {
    readonly writeTokenTicket: (file: string) => Effect.Effect<string>;
    readonly endWriteToken: (ticket: string) => Effect.Effect<void>;
    readonly exec: (
      script: string,
    ) =>
      | Effect.Effect<{ exitCode: number; stdout: string; stderr: string }, SealantPlatformError>
      | undefined;
  }) =>
    Effect.gen(function* () {
      const repo = yield* HarnessLayoutsRepo;
      const identities = yield* LinuxIdentitiesRepo;
      const tokens = yield* SessionChannelTokensRepo;
      const steps = makeHarnessLayoutSteps({
        flag: "person",
        repo,
        identities,
        anyRecorded: yield* repo.anyRecorded(),
        platform: yield* PersonLayoutPlatform,
        organizations: yield* OrganizationMembersRepo,
        sealant: {
          exec: (_workspace, argv) =>
            (
              answers.exec(argv[0] === "sh" ? (argv[2] ?? "") : argv.join(" ")) ??
              Effect.succeed({ exitCode: 0, stdout: "", stderr: "" })
            ).pipe(Effect.map((result) => ({ ...result, runId: execRunId }))),
        },
        harnessHome: "/workspace/harness-home",
        origin: "https://mend.example.com",
        fork: () => Effect.void,
        identityTicket: () => Effect.succeed("t".repeat(43)),
        discardTicket: () => {},
        // The real bulk revocation of a person's tokens, which a paste's must never meet.
        revokePersonToken: (launchId, accountId, issuedBefore) =>
          tokens.revokePerson(launchId, accountId, issuedBefore),
        writeTokenTicket: (input) => answers.writeTokenTicket(input.file),
        endWriteToken: (ticket) => answers.endWriteToken(ticket),
        loginReleaseGrace: Duration.zero,
      });
      return { steps, repo, identities };
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          harnessLayoutReposMemory(makeHarnessLayoutsMemoryState()),
          platformLayer,
          organizationsLayer,
        ),
      ),
    );
  const homeInput = {
    workspace,
    launchId: "launch-1",
    accountId: "user-maria",
    sessionId: "sess-1",
    worktreeId: "wt-1",
  };
  const tokenWorld = (
    options: {
      /** The exec after the redemption: answered, or failed, or held until the gate opens. */
      readonly execFails?: boolean;
      readonly execGate?: Deferred.Deferred<void>;
      readonly redeemed?: Deferred.Deferred<void>;
      /** How many revocations fail (a store outage) before one succeeds. */
      readonly revokeFails?: number;
    } = {},
  ) =>
    Effect.gen(function* () {
      const tokens = yield* SessionChannelTokensRepo;
      const minted: Array<string> = [];
      const forks: Array<Effect.Effect<void>> = [];
      let revokeFails = options.revokeFails ?? 0;
      const writeTokens = makeWriteTokens({
        revoke: (token) =>
          revokeFails-- > 0
            ? Effect.fail(
                new StorageUnavailable({
                  operation: "revokeToken",
                  message: "the store is down",
                  cause: null,
                }),
              )
            : tokens.revokeToken(token),
        fork: (effect) => Effect.sync(() => void forks.push(effect)),
        ttl: Duration.millis(WRITE_TOKEN_TTL_MS),
        backoff: Duration.millis(1),
        sweepEvery: Duration.millis(1),
      });
      let counter = 0;
      const files = new Map<string, string>();
      const world = yield* tokenSteps({
        writeTokenTicket: (file) =>
          Effect.sync(() => {
            const ticket = String(counter++).padStart(43, "w");
            files.set(ticket, file);
            writeTokens.track(ticket);
            return ticket;
          }),
        endWriteToken: (ticket) => writeTokens.end(ticket),
        exec: (script) => {
          const ticket = [...files.keys()].find((candidate) => script.includes(candidate));
          if (ticket === undefined) return undefined;
          return Effect.gen(function* () {
            // The root exec redeems its ticket, as the engine answers it: minted only while its
            // write is open, as a write's own token; then the exec goes on.
            if (!writeTokens.beginMint(ticket)) {
              return { exitCode: 3, stdout: "", stderr: "mend: the pickup was refused\n" };
            }
            const token = yield* tokens.issueWrite("launch-1", "user-maria");
            minted.push(token);
            yield* writeTokens.minted(ticket, token);
            if (options.redeemed !== undefined)
              yield* Deferred.succeed(options.redeemed, undefined);
            if (options.execGate !== undefined) yield* Deferred.await(options.execGate);
            if (options.execFails === true) {
              return yield* new SealantPlatformError({
                code: "transport_lost",
                status: null,
                message: "the exec's result was lost after its pickup",
                cause: null,
              });
            }
            return { exitCode: 0, stdout: "", stderr: "" };
          });
        },
      });
      const layout = yield* world.steps.decide(decideInput("launch-1"));
      const alice = yield* world.identities.ensureIdentity("user-alice");
      yield* world.steps.settlePrepare({
        layout,
        ...settleInput(
          "launch-1",
          `mend-layout probed\nmend-layout made ${alice.name}\nmend-layout ready\n`,
        ),
      });
      const live = (token: string | undefined) =>
        token === undefined
          ? Effect.succeed(false)
          : tokens.resolve(token).pipe(Effect.map((row) => row?.accountId === "user-maria"));
      return { ...world, minted, forks, writeTokens, live, files };
    });

  it("gives each write a token of its own, in a file of its own, and ending one leaves the other's", async () => {
    await run(
      Effect.gen(function* () {
        const w = yield* tokenWorld();
        const scopeA = yield* Scope.make();
        const scopeB = yield* Scope.make();
        const a = yield* w.steps.homeForWrite(homeInput).pipe(Scope.provide(scopeA));
        const b = yield* w.steps.homeForWrite(homeInput).pipe(Scope.provide(scopeB));
        expect(a?.tokenFile).toMatch(/^\/run\/mend\/write-tokens\/[0-9]{13}-[0-9a-f]{32}$/);
        expect(b?.tokenFile).not.toBe(a?.tokenFile);
        expect(w.minted).toHaveLength(2);
        const [tokenA, tokenB] = w.minted;
        // A ends while B still writes: only A's token goes.
        yield* Scope.close(scopeA, Exit.void);
        expect(yield* w.live(tokenA)).toBe(false);
        expect(yield* w.live(tokenB)).toBe(true);
        yield* Scope.close(scopeB, Exit.void);
        expect(yield* w.live(tokenB)).toBe(false);
      }),
    );
  });

  it("revokes the write's token when its exec fails after the token was minted", async () => {
    await run(
      Effect.gen(function* () {
        const w = yield* tokenWorld({ execFails: true });
        const outcome = yield* Effect.scoped(w.steps.homeForWrite(homeInput)).pipe(Effect.result);
        expect(outcome._tag).toBe("Failure");
        expect(w.minted).toHaveLength(1);
        expect(yield* w.live(w.minted[0])).toBe(false);
      }),
    );
  });

  it("revokes the write's token when the write is interrupted after the token was minted", async () => {
    await run(
      Effect.gen(function* () {
        const execGate = yield* Deferred.make<void>();
        const redeemed = yield* Deferred.make<void>();
        const w = yield* tokenWorld({ execGate, redeemed });
        const fiber = yield* Effect.forkChild(Effect.scoped(w.steps.homeForWrite(homeInput)));
        yield* Deferred.await(redeemed);
        yield* Fiber.interrupt(fiber);
        expect(w.minted).toHaveLength(1);
        expect(yield* w.live(w.minted[0])).toBe(false);
      }),
    );
  });

  it("revokes a token minted after its write already ended", async () => {
    await run(
      Effect.gen(function* () {
        const w = yield* tokenWorld();
        const tokens = yield* SessionChannelTokensRepo;
        w.writeTokens.track("late-ticket");
        yield* w.writeTokens.end("late-ticket");
        const token = yield* tokens.issuePerson("launch-1", "user-maria");
        yield* w.writeTokens.minted("late-ticket", token);
        expect(yield* w.live(token)).toBe(false);
      }),
    );
  });

  it("retries a failed revocation, then keeps it and sweeps it until the store answers", async () => {
    await run(
      Effect.gen(function* () {
        // Two failures: the third try at once revokes it.
        const brief = yield* tokenWorld({ revokeFails: 2 });
        yield* Effect.scoped(brief.steps.homeForWrite(homeInput));
        expect(yield* brief.live(brief.minted[0])).toBe(false);
        expect(brief.writeTokens.unrevoked()).toBe(0);
        expect(brief.forks).toHaveLength(0);
        // Four: the write ends with its token still live, kept, and the sweep revokes it.
        const outage = yield* tokenWorld({ revokeFails: 4 });
        yield* Effect.scoped(outage.steps.homeForWrite(homeInput));
        expect(yield* outage.live(outage.minted[0])).toBe(true);
        expect(outage.writeTokens.unrevoked()).toBe(1);
        expect(outage.forks).toHaveLength(1);
        const [sweep] = outage.forks;
        if (sweep !== undefined) yield* sweep;
        expect(yield* outage.live(outage.minted[0])).toBe(false);
        expect(outage.writeTokens.unrevoked()).toBe(0);
      }),
    );
  });

  it("gives a person already made here a token of the write's own too, which their release never takes (615-r3-2)", async () => {
    await run(
      Effect.gen(function* () {
        const w = yield* tokenWorld();
        // Maria's first real process: made, her logins written, her own token.
        yield* w.steps.processAs({
          ...homeInput,
          harness: "shell",
          live: Effect.succeed(new Set<string>()),
        });
        const scope = yield* Scope.make();
        const home = yield* w.steps.homeForWrite(homeInput).pipe(Scope.provide(scope));
        expect(home?.tokenFile).toMatch(/^\/run\/mend\/write-tokens\/[0-9]{13}-[0-9a-f]{32}$/);
        expect(w.minted).toHaveLength(1);
        // Her process ends and the idle check releases her: her tokens go in bulk, the open
        // paste's stays until its own write ends. (A moment later, so the bulk revocation's
        // "issued before" takes in the paste's token: it is spared by what it is, not by timing.)
        yield* Effect.sleep("5 millis");
        yield* w.steps.releaseIdle({
          workspaceId: workspace.id,
          workspace: Effect.succeed(workspace),
          live: Effect.succeed(new Set<string>()),
          launcher: Effect.succeed("user-alice"),
        });
        expect(yield* w.live(w.minted[0])).toBe(true);
        yield* Scope.close(scope, Exit.void);
        expect(yield* w.live(w.minted[0])).toBe(false);
      }),
    );
  });

  it("mints nothing for a redemption that comes after its write ended (615-r3-4)", async () => {
    await run(
      Effect.gen(function* () {
        const w = yield* tokenWorld();
        const tickets: Array<string> = [];
        const scope = yield* Scope.make();
        // The ticket is made, then the write ends before anything redeems it.
        yield* w.steps.homeForWrite(homeInput).pipe(
          Scope.provide(scope),
          Effect.tap(() => Effect.sync(() => tickets.push(...w.files.keys()))),
        );
        const [ticket] = tickets;
        expect(w.minted).toHaveLength(1);
        yield* Scope.close(scope, Exit.void);
        if (ticket === undefined) throw new Error("no ticket");
        expect(w.writeTokens.beginMint(ticket)).toBe(false);
        expect(w.writeTokens.open()).toBe(0);
      }),
    );
  });

  it("is null in a shared executor", async () => {
    await run(
      Effect.gen(function* () {
        const w = yield* tokenWorld();
        const shared = yield* Effect.scoped(
          w.steps.homeForWrite({ ...homeInput, launchId: "launch-unknown" }),
        );
        expect(shared).toBeNull();
        expect(w.minted).toEqual([]);
      }),
    );
  });
});

describe("a fallback's Remote-SSH reset (docs/adr/0016, decision 10)", () => {
  const fallbackStdout = "mend-layout probed\nmend-layout missing no sudo\n";

  /** A person launch whose prepare falls back, its reset forked into `forks`, told into `told`. */
  const fallBack = (core: CoreCalls, forks: Array<Effect.Effect<void>>, told: Array<boolean>) =>
    Effect.gen(function* () {
      const { steps } = yield* stepsWith("person", makeHarnessLayoutsMemoryState(), {
        platform: platformOf(core),
        forks,
      });
      const layout = yield* steps.decide(decideInput("launch-ssh"));
      const settled = yield* steps.settlePrepare({
        layout,
        ...settleInput("launch-ssh", fallbackStdout),
        onSshReset: (resolved) => Effect.sync(() => told.push(resolved)),
      });
      return { steps, settled };
    });

  it("never holds the launch: a reset sealant never answers is left running beside it", async () => {
    const core = coreCalls();
    core.sshAnswers.push("never");
    const forks: Array<Effect.Effect<void>> = [];
    const told: Array<boolean> = [];
    const { settled } = await Effect.runPromise(fallBack(core, forks, told));
    expect(settled.layout).toBe("shared");
    // Settled, logins at /root, and the reset not even begun: it is one fork nothing awaits.
    expect(core.calls).toEqual([
      expect.stringMatching(/^delete:/),
      expect.stringMatching(/^post:.*:\/root$/),
    ]);
    expect(forks).toHaveLength(1);
    expect(told).toEqual([]);
  });

  effectIt.effect(
    "is retried with backoff, said on the line until sealant takes it, then taken off",
    () =>
      Effect.gen(function* () {
        const core = coreCalls();
        core.sshAnswers.push(false, false, true);
        const forks: Array<Effect.Effect<void>> = [];
        const told: Array<boolean> = [];
        yield* fallBack(core, forks, told);
        const [reset] = forks;
        if (reset === undefined) throw new Error("no reset forked");
        const fiber = yield* Effect.forkChild(reset);
        const attempts = () => core.calls.filter((call) => call === "ssh-user:root").length;
        // Refused at once, then 1 s later: the line says Remote-SSH is down.
        yield* TestClock.adjust("1 second");
        expect(attempts()).toBe(2);
        expect(told).toEqual([false, false]);
        // Taken 2 s after that: the line is told it is back.
        yield* TestClock.adjust("2 seconds");
        yield* Fiber.join(fiber);
        expect(attempts()).toBe(3);
        expect(told).toEqual([false, false, true]);
      }),
  );

  effectIt.effect(
    "still pending after its last attempt, is tried again at the executor's next process start",
    () =>
      Effect.gen(function* () {
        const core = coreCalls();
        core.sshAnswers.push(...Array.from({ length: 8 }, () => false));
        const forks: Array<Effect.Effect<void>> = [];
        const told: Array<boolean> = [];
        const { steps } = yield* fallBack(core, forks, told);
        const [first] = forks;
        if (first === undefined) throw new Error("no reset forked");
        const fiber = yield* Effect.forkChild(first);
        yield* TestClock.adjust("3 minutes");
        yield* Fiber.join(fiber);
        expect(core.calls.filter((call) => call === "ssh-user:root")).toHaveLength(8);
        expect(told.every((resolved) => !resolved)).toBe(true);
        // A shell in the fallback executor: its start forks the reset again, and sealant takes it.
        yield* steps.processAs({
          workspace,
          launchId: "launch-ssh",
          accountId: "user-fixture",
          sessionId: "s-1",
          worktreeId: "wt-1",
          harness: "shell",
          live: Effect.succeed(new Set<string>()),
        });
        expect(forks).toHaveLength(2);
        const [, again] = forks;
        if (again === undefined) throw new Error("no second reset forked");
        yield* again;
        expect(told.at(-1)).toBe(true);
        // Taken: a later start forks nothing.
        yield* steps.processAs({
          workspace,
          launchId: "launch-ssh",
          accountId: "user-fixture",
          sessionId: "s-1",
          worktreeId: "wt-1",
          harness: "shell",
          live: Effect.succeed(new Set<string>()),
        });
        expect(forks).toHaveLength(2);
      }),
  );

  it("is dropped with the executor", async () => {
    const core = coreCalls();
    const forks: Array<Effect.Effect<void>> = [];
    const told: Array<boolean> = [];
    const { steps } = await Effect.runPromise(fallBack(core, forks, told));
    steps.forgetExecutor(workspace.id);
    const [reset] = forks;
    if (reset === undefined) throw new Error("no reset forked");
    await Effect.runPromise(reset);
    expect(core.calls.filter((call) => call === "ssh-user:root")).toEqual([]);
  });

  it("survives a restart: the fallback's record makes the reset pending again at the executor's next process start (review 2 of mend#641, N3)", async () => {
    const state = makeHarnessLayoutsMemoryState();
    const core = coreCalls();
    core.sshAnswers.push(false);
    const forks: Array<Effect.Effect<void>> = [];
    const told: Array<boolean> = [];
    await Effect.runPromise(
      Effect.gen(function* () {
        const { steps } = yield* stepsWith("person", state, { platform: platformOf(core), forks });
        const layout = yield* steps.decide(decideInput("launch-ssh"));
        const settled = yield* steps.settlePrepare({
          layout,
          ...settleInput("launch-ssh", fallbackStdout),
          onSshReset: (resolved) => Effect.sync(() => told.push(resolved)),
        });
        expect(settled.layout).toBe("shared");
      }),
    );
    expect(forks).toHaveLength(1);
    // Mend restarts before the reset reached sealant (it never ran): new steps over the same store,
    // and sealant takes the reset this time.
    core.sshAnswers.length = 0;
    const afterRestart: Array<Effect.Effect<void>> = [];
    const toldAfter: Array<boolean> = [];
    const start = (steps: HarnessLayoutSteps) =>
      steps.processAs({
        workspace,
        launchId: "launch-ssh",
        accountId: "user-fixture",
        sessionId: "s-1",
        worktreeId: "wt-1",
        harness: "shell",
        live: Effect.succeed(new Set<string>()),
        onSshReset: (resolved) => Effect.sync(() => toldAfter.push(resolved)),
      });
    await Effect.runPromise(
      Effect.gen(function* () {
        const { steps } = yield* stepsWith("person", state, {
          platform: platformOf(core),
          forks: afterRestart,
        });
        yield* start(steps);
        expect(afterRestart).toHaveLength(1);
        const [reset] = afterRestart;
        if (reset === undefined) throw new Error("no reset forked");
        yield* reset;
        expect(core.calls.filter((call) => call === "ssh-user:root")).toHaveLength(1);
        // Taken by sealant: the next start forks nothing more.
        yield* start(steps);
        expect(afterRestart).toHaveLength(1);
      }),
    );
  });
});

/** The execs that made or ensured someone's user. */
const userExecs = (execs: ReadonlyArray<{ readonly script: string }>) =>
  execs.filter((exec) => exec.script.includes("mend_person "));

describe("a start while its executor's prepare runs (SLNT-1038)", () => {
  /**
   * Alice's person launch on a fresh worktree, decided and not yet settled: its prepare's exec,
   * whose probe reads `/etc/passwd`, is still running. Every exec the steps run is logged.
   */
  const preparing = (options: { readonly launchId?: string } = {}) =>
    Effect.gen(function* () {
      const launchId = options.launchId ?? "launch-1";
      const execs: Array<{ readonly script: string; readonly user: string | null }> = [];
      const log: Array<string> = [];
      const state = makeHarnessLayoutsMemoryState();
      const core = coreCalls();
      const made = yield* stepsWith("person", state, {
        platform: platformOf(core),
        execs,
        log,
        grace: Duration.zero,
      });
      const layout = yield* made.steps.decide(decideInput(launchId));
      const alice = yield* made.identities.ensureIdentity("user-alice");
      const maria = yield* made.identities.ensureIdentity("user-maria");
      return { ...made, layout, alice, maria, execs, log, state, core, launchId };
    });

  const startOf = (steps: HarnessLayoutSteps, accountId: string, launchId: string = "launch-1") =>
    steps.processAs({
      workspace,
      launchId,
      accountId,
      sessionId: "sess-1",
      worktreeId: "wt-1",
      harness: "claude",
      live: Effect.succeed(new Set<string>()),
    });

  effectIt.effect(
    "makes nobody's user until the prepare settles, then makes the shell's person",
    () =>
      Effect.gen(function* () {
        const world = yield* preparing();
        // Maria opens a shell while Alice's launch is still in its prepare.
        const starting = yield* startOf(world.steps, "user-maria").pipe(Effect.forkChild);
        yield* TestClock.adjust(Duration.seconds(5));
        expect(starting.pollUnsafe()).toBeUndefined();
        expect(userExecs(world.execs)).toEqual([]);
        yield* world.steps.settlePrepare({
          layout: world.layout,
          ...settleInput(
            world.launchId,
            `mend-layout probed\nmend-layout made ${world.alice.name}\nmend-layout ready\n`,
          ),
        });
        const started = yield* Fiber.join(starting);
        expect(started?.user.name).toBe(world.maria.name);
        expect(userExecs(world.execs).map((exec) => exec.script)).toEqual([
          expect.stringContaining(`mend_person ${world.maria.name} `),
        ]);
        // The image's answer is the prepare's own: yes, confirmed.
        expect([...world.state.capabilities.values()].map((record) => record.person)).toEqual([
          true,
        ]);
      }),
  );

  effectIt.effect(
    "a prepare that falls back to shared: the waiting shell makes no user and runs as root, as the session does",
    () =>
      Effect.gen(function* () {
        const world = yield* preparing();
        const starting = yield* startOf(world.steps, "user-alice").pipe(Effect.forkChild);
        yield* TestClock.adjust(Duration.seconds(1));
        expect(starting.pollUnsafe()).toBeUndefined();
        const settled = yield* world.steps.settlePrepare({
          layout: world.layout,
          ...settleInput(
            world.launchId,
            "mend-layout missing no ACLs on /workspace\nmend-layout probed\n",
          ),
        });
        expect(settled.layout).toBe("shared");
        expect(yield* Fiber.join(starting)).toBeNull();
        expect(userExecs(world.execs)).toEqual([]);
        // And every start after it, as before.
        expect(yield* startOf(world.steps, "user-maria")).toBeNull();
        expect(userExecs(world.execs)).toEqual([]);
      }),
  );

  effectIt.effect("a refused prepare refuses the waiting shell in the launch's words", () =>
    Effect.gen(function* () {
      const world = yield* preparing();
      const starting = yield* startOf(world.steps, "user-maria").pipe(
        Effect.result,
        Effect.forkChild,
      );
      yield* TestClock.adjust(Duration.seconds(1));
      const refusal = yield* world.steps
        .settlePrepare({
          layout: world.layout,
          ...settleInput(
            world.launchId,
            `mend-layout probed\nmend-layout failed ${world.alice.name} identity: Mend did not answer\n`,
          ),
        })
        .pipe(Effect.flip);
      const result = yield* Fiber.join(starting);
      expect(result._tag).toBe("Failure");
      if (result._tag === "Failure") {
        expect(result.failure).toMatchObject({
          _tag: "LaunchRefusedError",
          reason: "harness-layout",
        });
        expect(result.failure.message).toBe(refusal.message);
      }
      expect(userExecs(world.execs)).toEqual([]);
    }),
  );

  effectIt.effect(
    "an owner map sealant refused at create releases the waiting shell, refused",
    () =>
      Effect.gen(function* () {
        const world = yield* preparing();
        const starting = yield* startOf(world.steps, "user-maria").pipe(
          Effect.result,
          Effect.forkChild,
        );
        yield* TestClock.adjust(Duration.seconds(1));
        const refused = yield* world.steps.refusedOwnerMap({
          layout: world.layout,
          launchId: world.launchId,
          error: coreRefused("owner-map-unsupported"),
        });
        const result = yield* Fiber.join(starting);
        expect(result._tag).toBe("Failure");
        if (result._tag === "Failure") expect(result.failure.message).toBe(refused?.message);
        expect(userExecs(world.execs)).toEqual([]);
      }),
  );

  effectIt.effect(
    "a prepare that never settles: the shell is refused once at the bound, having made nothing, and the next start does not wait",
    () =>
      Effect.gen(function* () {
        const world = yield* preparing();
        const starting = yield* startOf(world.steps, "user-maria").pipe(
          Effect.result,
          Effect.forkChild,
        );
        yield* TestClock.adjust(Duration.seconds(PREPARE_WAIT_SECONDS - 1));
        expect(starting.pollUnsafe()).toBeUndefined();
        yield* TestClock.adjust(Duration.seconds(1));
        const result = yield* Fiber.join(starting);
        expect(result._tag).toBe("Failure");
        if (result._tag === "Failure") {
          expect(result.failure.message).toBe(PREPARE_UNSETTLED_REFUSAL);
        }
        expect(userExecs(world.execs)).toEqual([]);
        const again = yield* startOf(world.steps, "user-maria");
        expect(again?.user.name).toBe(world.maria.name);
      }),
  );

  effectIt.effect(
    "after a restart nothing waits: no probe of this process is left, and the store says person",
    () =>
      Effect.gen(function* () {
        const world = yield* preparing();
        const restarted = yield* stepsWith("person", world.state, {
          platform: platformOf(world.core),
          execs: world.execs,
          log: world.log,
          grace: Duration.zero,
        });
        const started = yield* startOf(restarted.steps, "user-maria");
        expect(started?.user.name).toBe(world.maria.name);
        expect(userExecs(world.execs)).toHaveLength(1);
      }),
  );

  effectIt.effect("a paste into a person's home waits for the prepare as a shell does", () =>
    Effect.gen(function* () {
      const world = yield* preparing();
      const writing = yield* Effect.scoped(
        world.steps.homeForWrite({
          workspace,
          launchId: world.launchId,
          accountId: "user-maria",
          sessionId: "sess-1",
          worktreeId: "wt-1",
        }),
      ).pipe(Effect.forkChild);
      yield* TestClock.adjust(Duration.seconds(1));
      expect(writing.pollUnsafe()).toBeUndefined();
      expect(world.execs).toEqual([]);
      yield* world.steps.settlePrepare({
        layout: world.layout,
        ...settleInput(
          world.launchId,
          "mend-layout missing no ACLs on /workspace\nmend-layout probed\n",
        ),
      });
      expect(yield* Fiber.join(writing)).toBeNull();
      expect(world.execs).toEqual([]);
    }),
  );
});
