import { type SetupClaimRequest, type SetupRunAgain, SetupRunsRepo } from "@mend/db";
import type { WorktreeId } from "@mend/domain";
import { ServiceStartSetup, type SetupDeclaration, SetupStepFailure } from "@mend/domain/workbench";
import {
  type ProcessUser,
  type SealantPlatformError,
  type WorkspaceRef,
  SealantProcesses,
  SealantWorkspaces,
} from "@mend/sealant";
import { exitUnlessInterrupted, logFailureByName } from "@mend/telemetry";
import { Deferred, Duration, Effect, Exit, Option, Ref, Schema } from "effect";

import { digestWorktreeFile } from "./recipes.ts";
import { WORKSPACE_REPO } from "./service-launch.ts";
import {
  outputTailOf,
  parseSetupInputs,
  SETUP_BUSY_POLL_MS,
  SETUP_LEASE_MS,
  SETUP_RENEW_MS,
  SETUP_STEP_LIMIT_MINUTES,
  type SetupInputDigest,
  setupFingerprint,
  setupInputsArgv,
  setupSiteKey,
  setupStepArgv,
  setupStopArgv,
} from "./setup.ts";

/**
 * Why setup did not let its plan go on, in the words the start reports. `failed` is set when a
 * step ran and did not finish, with the facts the words were written from.
 */
export class SetupNotRun extends Schema.TaggedError<SetupNotRun>()("SetupNotRun", {
  message: Schema.String,
  failed: Schema.optional(SetupStepFailure),
}) {}

/** The copy of the worktree Mend reads: beside this process, or only in the session's workspace. */
export type WorktreeCopy =
  | { readonly _tag: "Host"; readonly path: string }
  | { readonly _tag: "Workspace"; readonly workspace: WorkspaceRef };

/** The part of a recipe start's plan setup reads and reports to. */
export interface SetupPlan {
  readonly stopped: () => boolean;
  /** Done once a Stop reaches the plan. */
  readonly stopping: Deferred.Deferred<void>;
  readonly report: (setup: ServiceStartSetup) => Effect.Effect<void>;
}

/** Who setup runs as: the person's user and identity, exactly as their Service gets them. */
export interface SetupPerson {
  readonly user: ProcessUser;
  readonly env: Readonly<Record<string, string>>;
}

export interface SetupRun {
  readonly plan: SetupPlan;
  readonly setup: SetupDeclaration;
  readonly worktreeId: WorktreeId;
  readonly copy: WorktreeCopy;
  /** Where the steps run: the copy's workspace, or the session's for a co-located worktree. */
  readonly workspace: WorkspaceRef;
  readonly person: SetupPerson | null;
  readonly runsAs: string | null;
  readonly runAgain: SetupRunAgain;
  readonly resourceEnv?: Readonly<Record<string, string>>;
}

const SETUP_STOPPED = "a Stop came during setup";
const LOST_WORDS =
  "setup lost its claim on this directory (its lease was not renewed in time), so its run was stopped and nothing was started · start it again";
const LOST_UNSTOPPED =
  "setup lost its claim on this directory (its lease was not renewed in time) and its processes could not be confirmed stopped, so nothing was started · this directory stays claimed until a start here can stop them";
const UNSTOPPED =
  "its processes could not be confirmed stopped, so this directory stays claimed until a start here can stop them";
const claimLost = new SetupNotRun({ message: LOST_WORDS });

const report = (
  plan: SetupPlan,
  state: ServiceStartSetup["state"],
  step: string | null = null,
  reason: string | null = null,
) => plan.report(new ServiceStartSetup({ state, step, reason }));

const withOutput = (words: string, tail: string | null) =>
  tail === null || tail === "" ? words : `${words}\n--- output ---\n${tail}`;

/** Where a lapsed claim's processes are, as far as the platform answers. */
type LapsedWorkspace =
  | { readonly _tag: "Reached"; readonly workspace: WorkspaceRef }
  | { readonly _tag: "Gone" }
  | { readonly _tag: "Unreached" };

const pause = (plan: SetupPlan) =>
  Effect.raceFirst(
    Effect.sleep(Duration.millis(SETUP_BUSY_POLL_MS)),
    Deferred.await(plan.stopping),
  );

type StepEnd =
  | { readonly _tag: "Exited"; readonly exitCode: number; readonly output: string }
  | { readonly _tag: "OverLimit" };

const siteKeyOf = (run: Pick<SetupRun, "copy" | "worktreeId" | "workspace">) =>
  setupSiteKey(
    run.copy._tag === "Host"
      ? { _tag: "Host", worktreeId: run.worktreeId }
      : { _tag: "Executor", workspaceId: run.workspace.id },
  );

/**
 * Runs a recipe start's `[setup]` once per site and fingerprint (ADR 0017, decision 4), outside
 * the lifecycle permit. One claimant at a time runs it in a site: a lapsed claim's processes are
 * stopped before another starts there, and a claimant whose claim lapses stops its own.
 */
/** Runs a worktree's setup once per change of its inputs. */
export interface SetupRunner {
  readonly run: (run: SetupRun) => Effect.Effect<void, SetupNotRun>;
  readonly inputsChanged: (
    run: Pick<SetupRun, "person" | "worktreeId" | "workspace" | "setup" | "copy">,
  ) => Effect.Effect<boolean>;
}

export const makeSetupRunner: Effect.Effect<
  SetupRunner,
  never,
  SealantProcesses | SealantWorkspaces | SetupRunsRepo
> = Effect.gen(function* () {
  const sealantWorkspaces = yield* SealantWorkspaces;
  const sealantProcesses = yield* SealantProcesses;
  const setupRuns = yield* SetupRunsRepo;

  const execAs = (
    workspace: WorkspaceRef,
    person: SetupPerson | null,
    argv: ReadonlyArray<string>,
    cwd?: string,
  ) =>
    sealantProcesses.exec(workspace.id, argv, {
      ...(cwd === undefined ? {} : { cwd }),
      ...(person === null ? {} : { user: person.user }),
    });

  const notRun = (message: string, failed?: SetupStepFailure) =>
    new SetupNotRun(failed === undefined ? { message } : { message, failed });
  const platformFailed = (error: SealantPlatformError) =>
    notRun(`setup did not run · ${error.message}`);

  /** A run's processes, wherever they are, found by their marker; as root, whoever they run as. */
  const stopRun = (workspace: WorkspaceRef, claimId: string) =>
    sealantProcesses.exec(workspace.id, setupStopArgv(claimId)).pipe(
      Effect.map((result) => result.exitCode === 0),
      Effect.orElseSucceed(() => false),
    );

  const fingerprintOf = Effect.fnUntraced(function* (run: SetupRun) {
    const { copy, setup, workspace } = run;
    const image = yield* sealantWorkspaces
      .bootedImage(workspace.id)
      .pipe(Effect.orElseSucceed((): string | null => null));
    if (copy._tag === "Host") {
      const inputs: SetupInputDigest[] = [];
      for (const path of setup.inputs) {
        const digest = yield* digestWorktreeFile(copy.path, path).pipe(
          Effect.mapError((error) => notRun(`setup did not run · input ${error.message}`)),
        );
        inputs.push({ path, digest });
      }
      return setupFingerprint({ run: setup.run, inputs, platform: null, image });
    }
    const readId = crypto.randomUUID();
    const read = yield* execAs(
      workspace,
      run.person,
      setupInputsArgv(WORKSPACE_REPO, setup.inputs, readId),
    ).pipe(
      Effect.mapError(platformFailed),
      Effect.raceFirst(
        Deferred.await(run.plan.stopping).pipe(
          Effect.andThen(stopRun(workspace, readId)),
          Effect.andThen(Effect.fail(notRun(SETUP_STOPPED))),
        ),
      ),
    );
    const parsed = read.exitCode === 0 ? parseSetupInputs(read.stdout, setup.inputs) : null;
    if (parsed === null || parsed._tag === "Unreadable") {
      return yield* notRun(
        `setup did not run · its inputs could not be read in the session workspace (exit ${read.exitCode})${parsed === null ? "" : `: ${parsed.reason}`}`,
      );
    }
    if (parsed._tag === "Refused") {
      return yield* notRun(`setup did not run · input ${parsed.path} ${parsed.reason}`);
    }
    return setupFingerprint({
      run: setup.run,
      inputs: parsed.inputs,
      platform: parsed.platform,
      image,
    });
  });

  /**
   * The site's claim, or what decides this start without one. The fingerprint is read after any
   * wait, so a start that waited behind another's setup decides on the inputs as they are now.
   */
  const claimSite = Effect.fnUntraced(function* (run: SetupRun) {
    const { plan } = run;
    const workspaceId = run.workspace.id;
    const siteKey = siteKeyOf(run);
    let fenced: string | null = null;
    for (;;) {
      if (plan.stopped()) return yield* notRun(SETUP_STOPPED);
      const request: SetupClaimRequest = {
        siteKey,
        worktreeId: run.worktreeId,
        workspaceId,
        fingerprint: yield* fingerprintOf(run),
        runsAs: run.runsAs,
        runAgain: run.runAgain,
        leaseMs: SETUP_LEASE_MS,
        fenced,
      };
      const claim = yield* setupRuns.claim(request);
      if (claim._tag === "Busy") {
        yield* report(plan, "waiting", null, "another start is running setup here");
        while (!plan.stopped() && (yield* setupRuns.busy(siteKey))) yield* pause(plan);
        continue;
      }
      if (claim._tag !== "Stale") return claim;
      yield* report(plan, "waiting", null, "an earlier setup here stopped answering · ending it");
      const where: LapsedWorkspace =
        claim.workspaceId === workspaceId
          ? { _tag: "Reached", workspace: run.workspace }
          : yield* sealantWorkspaces
              .workspaceStatus(claim.workspaceId)
              .pipe(Effect.as<WorkspaceRef>({ id: claim.workspaceId }))
              .pipe(
                Effect.map((workspace): LapsedWorkspace => ({ _tag: "Reached", workspace })),
                Effect.catch((error) =>
                  Effect.succeed<LapsedWorkspace>(
                    error.status === 404 || error.code === "WorkspaceNotFoundError"
                      ? { _tag: "Gone" }
                      : { _tag: "Unreached" },
                  ),
                ),
              );
      // Taken over only once its processes are known stopped, or gone with their workspace.
      if (
        where._tag === "Gone" ||
        (where._tag === "Reached" && (yield* stopRun(where.workspace, claim.claimId)))
      ) {
        fenced = claim.claimId;
        continue;
      }
      yield* report(
        plan,
        "waiting",
        null,
        "an earlier setup here can't be reached to stop it · waiting until it ends or its workspace does",
      );
      yield* pause(plan);
    }
  });

  /**
   * Fails once the claim is no longer held, or a renewal does not land before its lease would
   * lapse, whatever stopped it landing.
   */
  const holdClaim = (claimId: string) =>
    Effect.sleep(Duration.millis(SETUP_RENEW_MS)).pipe(
      Effect.andThen(
        setupRuns
          .renew(claimId, SETUP_LEASE_MS)
          .pipe(
            Effect.timeoutOption(Duration.millis(SETUP_LEASE_MS - SETUP_RENEW_MS)),
            logFailureByName("setup run: a claim renewal failed", { claimId }),
            exitUnlessInterrupted,
          ),
      ),
      Effect.flatMap((renewed) =>
        Exit.isSuccess(renewed) && Option.getOrElse(renewed.value, () => false)
          ? Effect.void
          : Effect.fail(claimLost),
      ),
      Effect.forever,
    );

  /** `ended` is false from a step's start until its processes are known to have ended. */
  const runStep = (run: SetupRun, claimId: string, step: string, ended: Ref.Ref<boolean>) => {
    const stopProcesses = stopRun(run.workspace, claimId).pipe(
      Effect.flatMap((stopped) => (stopped ? Ref.set(ended, true) : Effect.void)),
    );
    return Ref.set(ended, false).pipe(
      Effect.andThen(
        execAs(
          run.workspace,
          run.person,
          setupStepArgv(claimId, step, { ...run.resourceEnv, ...run.person?.env }),
          WORKSPACE_REPO,
        ),
      ),
      Effect.tap(() => Ref.set(ended, true)),
      Effect.map(
        (result): StepEnd => ({
          _tag: "Exited",
          exitCode: result.exitCode,
          output: `${result.stdout}${result.stdout !== "" && result.stderr !== "" ? "\n" : ""}${result.stderr}`,
        }),
      ),
      // Exec cannot be cancelled: whatever ends the wait first ends the step's processes.
      Effect.onError(() => stopProcesses),
      Effect.catchIf(
        (error) => error.code === "exec_timeout",
        (): Effect.Effect<StepEnd> => Effect.succeed({ _tag: "OverLimit" }),
      ),
      Effect.mapError(platformFailed),
      Effect.raceFirst(
        Deferred.await(run.plan.stopping).pipe(
          Effect.andThen(
            stopProcesses.pipe(Effect.andThen(Effect.sleep("5 seconds")), Effect.forever),
          ),
        ),
      ),
    );
  };

  /**
   * Stamped done only when every step exited 0, no Stop came, and the claim was still held. A step
   * whose processes may still run is never stamped failed: its claim is all that fences them.
   */
  const runSteps = Effect.fnUntraced(function* (
    run: SetupRun,
    claimId: string,
    ended: Ref.Ref<boolean>,
  ) {
    const { plan } = run;
    let tail = "";
    for (const step of run.setup.run) {
      if (plan.stopped()) return yield* notRun(SETUP_STOPPED);
      yield* report(plan, "running", step);
      const end = yield* runStep(run, claimId, step, ended);
      if (plan.stopped()) return yield* notRun(SETUP_STOPPED);
      if (end._tag === "Exited" && end.exitCode === 0) {
        tail = outputTailOf(end.output);
        continue;
      }
      const why =
        end._tag === "OverLimit"
          ? `\`${step}\` ran past ${SETUP_STEP_LIMIT_MINUTES} minutes, the longest one setup step may run, so it was stopped`
          : `\`${step}\` exited ${end.exitCode}`;
      const outputTail = end._tag === "Exited" ? outputTailOf(end.output) : "";
      if (yield* Ref.get(ended)) {
        yield* setupRuns.finish(claimId, {
          state: "failed",
          exitCode: end._tag === "Exited" ? end.exitCode : null,
          outputTail: outputTail === "" ? why : outputTail,
        });
      }
      yield* report(plan, "failed", step, why);
      return yield* notRun(
        withOutput(`setup did not finish, so nothing was started · ${why}`, outputTail),
        new SetupStepFailure({
          step,
          ended:
            end._tag === "OverLimit"
              ? { _tag: "OverLimit", limitMinutes: SETUP_STEP_LIMIT_MINUTES }
              : { _tag: "Exited", exitCode: end.exitCode },
          output: outputTail,
        }),
      );
    }
    if (plan.stopped()) return yield* notRun(SETUP_STOPPED);
    if (!(yield* setupRuns.finish(claimId, { state: "done", exitCode: 0, outputTail: tail }))) {
      return yield* notRun(LOST_WORDS);
    }
    if (plan.stopped()) return yield* notRun(SETUP_STOPPED);
    yield* report(plan, "ran");
  });

  const inputsChanged = Effect.fnUntraced(function* (
    run: Pick<SetupRun, "setup" | "worktreeId" | "copy" | "workspace" | "person">,
  ) {
    const stamp = yield* setupRuns.stampAt(siteKeyOf(run));
    if (stamp === null) return false;
    const never = yield* Deferred.make<void>();
    const plan: SetupPlan = { stopped: () => false, stopping: never, report: () => Effect.void };
    return yield* fingerprintOf({ ...run, plan, runsAs: null, runAgain: "never" }).pipe(
      Effect.map((fingerprint) => fingerprint !== stamp),
      Effect.catchTag("SetupNotRun", () => Effect.succeed(false)),
    );
  });

  const runSetup = Effect.fn("SetupRunner.run")(function* (run: SetupRun) {
    const claim = yield* claimSite(run);
    if (claim._tag === "Done") return yield* report(run.plan, "unchanged");
    if (claim._tag === "Failed") {
      const why = `it failed here (exit ${claim.exitCode ?? "unknown"}) and an automatic start does not run it again · a Start runs it`;
      yield* report(run.plan, "failed", null, why);
      return yield* notRun(withOutput(`setup ${why}`, claim.outputTail));
    }
    const { claimId } = claim;
    const ended = yield* Ref.make(true);
    yield* runSteps(run, claimId, ended).pipe(
      Effect.raceFirst(holdClaim(claimId)),
      // However the run ended: a Stop takes back what its claim left, a stamp written meanwhile
      // included, and a run whose processes may still run keeps its claim.
      Effect.ensuring(
        Ref.get(ended).pipe(
          Effect.flatMap((known) =>
            !known
              ? Effect.void
              : run.plan.stopped()
                ? setupRuns.discard(claimId)
                : setupRuns.release(claimId),
          ),
        ),
      ),
      Effect.catch((error) =>
        Effect.flatMap(Ref.get(ended), (known) =>
          Effect.fail(
            known
              ? error
              : error === claimLost
                ? notRun(LOST_UNSTOPPED)
                : notRun(
                    `${error.message} · ${UNSTOPPED}`,
                    error instanceof SetupNotRun ? error.failed : undefined,
                  ),
          ),
        ),
      ),
    );
  });

  return { run: runSetup, inputsChanged };
});
