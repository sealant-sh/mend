import { type ExecutorAccess, SessionRunsRepo, SessionExecutorsRepo } from "@mend/db";
import { SealantRunId, SealantWorkspaceId } from "@mend/domain";
import { canSeeProject, type OrganizationRole, type ProjectTenancy } from "@mend/domain/workbench";
import {
  PrincipalSealantWorkspaces,
  SealantWorkspaces,
  type SealantWorkspacesShape,
  PrincipalSealantWorkspaceAccess,
  SealantWorkspaceAccess,
  type SealantWorkspaceAccessShape,
  PrincipalSealantCaptures,
  SealantCaptures,
  type SealantCapturesShape,
  PrincipalSealantRuns,
  SealantRuns,
  type SealantRunsShape,
  PrincipalSealantProcesses,
  SealantProcesses,
  type SealantProcessesShape,
  PrincipalSealantControlPlane,
  SealantControlPlane,
  type SealantControlPlaneShape,
  type PrincipalSealantPlatformServices,
  type SealantClientShape,
  SealantPlatformError,
  type SealantPlatformServices,
  SealantPrincipal,
} from "@mend/sealant";
import { Clock, Effect, Layer, Stream } from "effect";
import * as Context from "effect/Context";

/**
 * WHOSE PLATFORM IDENTITY A SEALANT CALL RUNS AS. One rule, applied here and nowhere else, so it
 * cannot drift (alpha 2026-10-06, 9e486cfc). sealant scopes a workspace, its processes and its runs
 * to the Sealant user that created it, and answers anyone else 404; the creator is the owner of
 * the session whose own launch made the executor (`SessionExecutorsRepo.executorSessionOf`).
 *
 * - **Observing and ending run as the creator, for any named person, unconditionally:** reading a
 *   workspace, a PTY or a run, reading a record, flushing captures, stopping the workspace.
 *   These only read what Mend already holds or take access away (closing a process is a close by
 *   its id), so they never depend on whether the asker may still work there.
 *   Above all, a 404 seen by someone who lost access is never read as "the executor is gone":
 *   liveness, removal and project-removal checks see what the creator sees (mend#558 review,
 *   P1-1, P2).
 * - **Acting in a workspace is lent only while both people may work there:** exec, a new PTY or
 *   pipe, a forward, a bind, a replan, a TTL renewal, a git read. The asker must still be a member
 *   of the project's organization who can see the project (`canSeeProject`), and the creator must
 *   still be a member of it, both read in one query (`SessionExecutorsRepo.executorAccessOf`). Otherwise
 *   the act is refused here (403), never handed to sealant as the creator. A creator who is no longer a member lends nothing: their
 *   executor is retired (`SessionEngine.windDownPerson`, `reconcileAccess`), and joiners start
 *   their own. A creator who is still a member keeps their executor whatever they can see: a
 *   project going private leaves their own sessions running, as the setting says.
 * - **A call that spends a person's own credentials stays with that person**, the principal in
 *   context: a create (the launcher's logins go into the workspace), inference, create keys. A
 *   harness run through the platform spends the logins its workspace was created with, so only
 *   the creator starts one (`refuseHarnessForOthers`; today only the retired queue calls it).
 * - A principal of nobody (`none`) is never lent anyone, and a workspace whose creator Mend has
 *   not recorded (a create not answered yet, a standby before its claim, the co-located store)
 *   is asked about as the principal in context, as it always was.
 *
 * **Authorization stays in Mend.** Callers authorize the act first (the routes' `SessionSteering`
 * and `ProjectAccess`, the engine's verbs on a session they were handed). Any member who can see a
 * project may start a session in a worktree and join its executor, so having a session there is
 * not part of the check: it would gate nothing a join does not already allow.
 *
 * **The platform identity is plumbing, never a login.** Which login a process spends is decided by
 * the process, not by whose Sealant user opened it: in a person-layout executor (docs/adr/0016) a
 * joiner's agent, shell or Service runs as the joiner's own Linux user, whose home only ever
 * receives the joiner's own logins (decision 5). In the shared layout every process in an executor
 * runs as root with the launcher's logins and GitHub token, whoever started it, and git through
 * its socket signs as the launcher (docs/adr/0013, "Capture mode with a joined worktree"). The
 * owner accepted that until per-person homes ship (2026-10-06); the rule does not change it.
 */
export class WorkspaceCaller extends Context.Service<
  WorkspaceCaller,
  {
    /** Run `self`, which observes or ends something of `workspaceId`, under the rule. */
    readonly observe: (
      workspaceId: string,
    ) => <A, E, R>(self: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
    /** `observe` for a stream about something of `workspaceId`: a session's output as it is written. */
    readonly observeStream: (
      workspaceId: string,
    ) => <A, E, R>(self: Stream.Stream<A, E, R>) => Stream.Stream<A, E, R>;
    /** Run `self`, which acts in `workspaceId`, under the rule: refused without standing. */
    readonly act: (
      workspaceId: string,
    ) => <A, E, R>(self: Effect.Effect<A, E, R>) => Effect.Effect<A, E | SealantPlatformError, R>;
    /** `observe` for a run, placed in its workspace by the session run that names it. */
    readonly observeRun: (
      runId: string,
    ) => <A, E, R>(self: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
    /** The same for a stream about a run. */
    readonly observeRunStream: (
      runId: string,
    ) => <A, E, R>(self: Stream.Stream<A, E, R>) => Stream.Stream<A, E, R>;
    /**
     * Succeeds when the principal in context may act in `workspaceId` (the act rule, with nothing
     * run): what a caller checks before input reaches a process that already exists, such as a
     * terminal attached for typing.
     */
    readonly mayAct: (workspaceId: string) => Effect.Effect<void, SealantPlatformError>;
    /** The Mend user Mend recorded as `workspaceId`'s creator; null when none is recorded. */
    readonly creatorOf: (workspaceId: string) => Effect.Effect<string | null>;
    /**
     * Mend just recorded `userId` as the creator of `workspaceId` (an accepted create or a
     * claimed standby): an earlier "none on record" no longer stands (mend#558 review 2, P2-2).
     */
    readonly recorded: (workspaceId: string, userId: string | null) => Effect.Effect<void>;
    /**
     * Fails when the principal in context is someone other than the workspace's known creator: a
     * harness run started through the platform spends the creator's logins.
     */
    readonly refuseHarnessForOthers: (
      workspaceId: string,
    ) => Effect.Effect<void, SealantPlatformError>;
  }
>()("@mend/sessions/WorkspaceCaller") {
  static readonly layer: Layer.Layer<
    WorkspaceCaller,
    never,
    SessionRunsRepo | SessionExecutorsRepo
  > = Layer.effect(
    WorkspaceCaller,
    Effect.gen(function* () {
      const sessions = yield* SessionExecutorsRepo;
      const sessionRuns = yield* SessionRunsRepo;
      const clock = yield* Clock.Clock;
      // A workspace's creator never changes, nor a run's workspace: an answer is kept for good, "none
      // on record" for `UNKNOWN_CREATOR_MS` (the co-located store records none, ever).
      const creators = new Map<string, string>();
      const unknownSince = new Map<string, number>();
      const runWorkspaces = new Map<string, string>();

      /** `trustUnknown` false: an act never rests on a cached "none on record" (review 2, P2-2). */
      const creatorOf = (workspaceId: string, trustUnknown = true): Effect.Effect<string | null> =>
        Effect.suspend(() => {
          const known = creators.get(workspaceId);
          if (known !== undefined) return Effect.succeed(known);
          const since = unknownSince.get(workspaceId);
          if (
            trustUnknown &&
            since !== undefined &&
            clock.currentTimeMillisUnsafe() - since < UNKNOWN_CREATOR_MS
          ) {
            return Effect.succeed(null);
          }
          return sessions.executorSessionOf(SealantWorkspaceId.make(workspaceId)).pipe(
            Effect.map((session) => {
              const userId = session?.ownerUserId ?? null;
              if (userId === null) {
                remember(unknownSince, workspaceId, clock.currentTimeMillisUnsafe());
                return null;
              }
              unknownSince.delete(workspaceId);
              remember(creators, workspaceId, userId);
              return userId;
            }),
          );
        });

      /** Observing and ending: the creator, for any named person. */
      const observer = (workspaceId: string): Effect.Effect<string | null> =>
        Effect.gen(function* () {
          const principal = yield* SealantPrincipal;
          if (principal.kind === "none") return null;
          const creator = yield* creatorOf(workspaceId);
          return creator === null || creator === principal.userId ? null : creator;
        });

      /** Acting: the creator, while both may work there; refused otherwise. */
      const actor = (
        workspaceId: string,
        trustUnknown = false,
      ): Effect.Effect<string | null, SealantPlatformError> =>
        Effect.gen(function* () {
          const principal = yield* SealantPrincipal;
          if (principal.kind === "none") return null;
          const creator = yield* creatorOf(workspaceId, trustUnknown);
          if (creator === null || creator === principal.userId) return null;
          const access = yield* sessions.executorAccessOf(
            SealantWorkspaceId.make(workspaceId),
            principal.userId,
          );
          if (access === null) return null;
          const refusal = actRefusal(access, principal.userId);
          if (refusal === null) return access.creatorUserId;
          yield* Effect.logInfo(
            "workspace caller: an act in another person's workspace refused",
          ).pipe(Effect.annotateLogs({ workspaceId, asker: principal.userId, code: refusal.code }));
          return yield* refusal;
        });

      const runWorkspace = (runId: string): Effect.Effect<string | null> =>
        Effect.suspend(() => {
          const known = runWorkspaces.get(runId);
          if (known !== undefined) return Effect.succeed(known);
          return sessionRuns.bySealantRunId(SealantRunId.make(runId)).pipe(
            Effect.map((run) => {
              if (run === null) return null;
              remember(runWorkspaces, runId, run.sealantWorkspaceId);
              return run.sealantWorkspaceId;
            }),
          );
        });

      const runObserver = (runId: string) =>
        runWorkspace(runId).pipe(
          Effect.flatMap((workspaceId) =>
            workspaceId === null ? Effect.succeed(null) : observer(workspaceId),
          ),
        );

      return {
        creatorOf: (workspaceId) => creatorOf(workspaceId),
        recorded: (workspaceId, userId) =>
          Effect.sync(() => {
            unknownSince.delete(workspaceId);
            if (userId !== null) remember(creators, workspaceId, userId);
          }),
        // A check before input on every terminal attach: a cached "none on record" stands (the
        // co-located store never records one), so it costs no query there (review 3, P3-6). The
        // act itself still re-reads it.
        mayAct: (workspaceId) => Effect.asVoid(actor(workspaceId, true)),
        observe: (workspaceId) => asLent(observer(workspaceId)),
        observeStream: (workspaceId) => asLentStream(observer(workspaceId)),
        act:
          (workspaceId) =>
          <A, E, R>(self: Effect.Effect<A, E, R>) =>
            Effect.flatMap(actor(workspaceId), (userId) => as(userId)(self)),
        observeRun: (runId) => asLent(runObserver(runId)),
        observeRunStream: (runId) => asLentStream(runObserver(runId)),
        refuseHarnessForOthers: (workspaceId) =>
          Effect.gen(function* () {
            const principal = yield* SealantPrincipal;
            const creator = yield* creatorOf(workspaceId);
            if (creator === null || principal.kind === "none") return;
            if (creator === principal.userId) return;
            return yield* new SealantPlatformError({
              code: "harness_login_not_yours",
              status: 403,
              message:
                "a harness run in this workspace spends the logins it was created with, which are another person's; only they start one",
              cause: null,
            });
          }),
      };
    }),
  );
}

/** How long "no creator on record" is believed before it is asked again. */
const UNKNOWN_CREATOR_MS = 10_000;
/** Past this many entries a cache starts over: bounded for a long-lived server. */
const CACHE_ENTRIES = 10_000;

/** Run `self` as `userId`; as the principal in context when it is null. */
const as =
  (userId: string | null) =>
  <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    userId === null
      ? self
      : Effect.provideService(self, SealantPrincipal, { kind: "user", userId });

/** `as` for a stream, the lender read once when it opens. */
const asLentStream =
  (lender: Effect.Effect<string | null>) =>
  <A, E, R>(self: Stream.Stream<A, E, R>): Stream.Stream<A, E, R> =>
    Stream.unwrap(
      Effect.map(lender, (userId) =>
        userId === null
          ? self
          : self.pipe(Stream.provideService(SealantPrincipal, { kind: "user", userId })),
      ),
    );

const asLent =
  (lender: Effect.Effect<string | null>) =>
  <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.flatMap(lender, (userId) => as(userId)(self));

/** Whether `userId`, with `role` in the project's organization, may work in its executors. */
export const mayWorkIn = (role: OrganizationRole | null, userId: string, project: ProjectTenancy) =>
  role !== null && canSeeProject(project, { userId, organizationId: project.organizationId, role });

/**
 * Why an act in another person's executor is not lent, in the words the session line and the
 * refusal carry; null when it is. Existing sessions in their own executor have a separate
 * lifetime rule: a visibility change does not end them.
 */
export const actRefusal = (access: ExecutorAccess, asker: string): SealantPlatformError | null => {
  if (!mayWorkIn(access.askerRole, asker, access.project)) {
    return new SealantPlatformError({
      code: "no_standing",
      status: 403,
      message:
        "you no longer have access to this project, so nothing runs for you in its workspaces",
      cause: null,
    });
  }
  // A creator who is still a member lends their executor whatever they can see: their own
  // sessions keep running in it when the project goes private (review 3 of mend#558, P1).
  if (access.creatorRole === null) {
    return new SealantPlatformError({
      code: "creator_no_access",
      status: 403,
      message:
        "the person who started this workspace is no longer a member of this organization, so nothing new runs in it · start a session of your own in this worktree",
      cause: null,
    });
  }
  return null;
};

const remember = <V>(cache: Map<string, V>, key: string, value: V) => {
  if (cache.size >= CACHE_ENTRIES) cache.clear();
  cache.set(key, value);
};

/*
 * The platform services under the rule (`WorkspaceCaller`), one function per service. Every
 * method is listed, none spread, so a method added to a service fails to compile here until
 * someone decides which side of the rule it is on.
 */

/** `SealantWorkspaces` under the rule (`WorkspaceCaller`). */
export const workspacesByWorkspaceCreator = (
  client: SealantWorkspacesShape,
  caller: WorkspaceCaller["Service"],
): SealantWorkspacesShape => {
  const look = caller.observe;
  const act = caller.act;
  return {
    // A person's own: the creator is whoever creates, and the launcher's logins go in.
    createWorkspace: (options, launch, watch) => client.createWorkspace(options, launch, watch),
    // A create key belongs to the person who created under it; callers ask as them.
    findWorkspaceByKey: (key) => client.findWorkspaceByKey(key),
    fenceWorkspaceCreate: (key) => client.fenceWorkspaceCreate(key),
    // Observing and ending: as the creator, whatever the asker's standing.
    workspaceStatus: (workspaceId) => look(workspaceId)(client.workspaceStatus(workspaceId)),
    restartWorkspace: (workspaceId) => act(workspaceId)(client.restartWorkspace(workspaceId)),
    // A person's homes, logins and dotfiles in the executor, and how its SSH sessions run: as the
    // creator, as the workspace handle the creator held did before Mend read workspaces by id.
    workspaceProcessUser: (workspaceId) =>
      look(workspaceId)(client.workspaceProcessUser(workspaceId)),
    sshAsRoot: (workspaceId) => look(workspaceId)(client.sshAsRoot(workspaceId)),
    launchProgress: (workspaceId) => look(workspaceId)(client.launchProgress(workspaceId)),
    stopWorkspace: (workspaceId, options) =>
      look(workspaceId)(client.stopWorkspace(workspaceId, options)),
    runtimeResourceId: (workspaceId, launchId) =>
      look(workspaceId)(client.runtimeResourceId(workspaceId, launchId)),
    launchedRuntime: (workspaceId) => look(workspaceId)(client.launchedRuntime(workspaceId)),
    executorScope: (workspaceId) => look(workspaceId)(client.executorScope(workspaceId)),
    runtimeDeadline: (workspaceId) => look(workspaceId)(client.runtimeDeadline(workspaceId)),
    bootedImage: (workspaceId) => look(workspaceId)(client.bootedImage(workspaceId)),
    expireWorkspace: (workspaceId, ttlSeconds) =>
      act(workspaceId)(client.expireWorkspace(workspaceId, ttlSeconds)),
    bindWorkspace: (workspaceId, options) =>
      act(workspaceId)(client.bindWorkspace(workspaceId, options)),
  };
};

/** `SealantWorkspaceAccess` under the rule (`WorkspaceCaller`). */
export const workspaceAccessByWorkspaceCreator = (
  client: SealantWorkspaceAccessShape,
  caller: WorkspaceCaller["Service"],
): SealantWorkspaceAccessShape => {
  const look = caller.observe;
  return {
    putCredentials: (workspaceId, options) =>
      look(workspaceId)(client.putCredentials(workspaceId, options)),
    releaseCredentials: (workspaceId, home) =>
      look(workspaceId)(client.releaseCredentials(workspaceId, home)),
    listCredentials: (workspaceId) => look(workspaceId)(client.listCredentials(workspaceId)),
    applyDotfiles: (workspaceId, options) =>
      look(workspaceId)(client.applyDotfiles(workspaceId, options)),
    // A workspace's network policy is its worktree's: Mend's own server applies it, for anyone.
    applyNetworkPolicy: (workspaceId, options) => client.applyNetworkPolicy(workspaceId, options),
    revokeAccess: (workspaceId, options) => client.revokeAccess(workspaceId, options),
  };
};

/** `SealantCaptures` under the rule (`WorkspaceCaller`). */
export const capturesByWorkspaceCreator = (
  client: SealantCapturesShape,
  caller: WorkspaceCaller["Service"],
): SealantCapturesShape => {
  const look = caller.observe;
  const act = caller.act;
  return {
    captureDrain: (workspaceId) => look(workspaceId)(client.captureDrain(workspaceId)),
    captureFlush: (workspaceId, kind) => look(workspaceId)(client.captureFlush(workspaceId, kind)),
    captureStatus: (workspaceId) => look(workspaceId)(client.captureStatus(workspaceId)),
    captureReplan: (workspaceId, options) =>
      act(workspaceId)(client.captureReplan(workspaceId, options)),
  };
};

/** `SealantRuns` under the rule (`WorkspaceCaller`). */
export const runsByWorkspaceCreator = (
  client: SealantRunsShape,
  caller: WorkspaceCaller["Service"],
): SealantRunsShape => {
  const run = caller.observeRun;
  const runStream = caller.observeRunStream;
  const harness = <A>(workspaceId: string, self: Effect.Effect<A, SealantPlatformError>) =>
    caller.refuseHarnessForOthers(workspaceId).pipe(Effect.andThen(self));
  return {
    readRun: (runId) => run(runId)(client.readRun(runId)),
    // A harness run spends the workspace's logins: its creator's alone.
    runHarness: (workspaceId, harnessValue, prompt, options) =>
      harness(workspaceId, client.runHarness(workspaceId, harnessValue, prompt, options)),
    startHarness: (workspaceId, harnessValue, prompt, options) =>
      harness(workspaceId, client.startHarness(workspaceId, harnessValue, prompt, options)),
    waitRun: (runId, options) => run(runId)(client.waitRun(runId, options)),
    recordStream: (runId, options) => runStream(runId)(client.recordStream(runId, options)),
    recordTimeline: (runId, options) => runStream(runId)(client.recordTimeline(runId, options)),
    recordCommands: (runId) => run(runId)(client.recordCommands(runId)),
    recordAudit: (runId) => run(runId)(client.recordAudit(runId)),
    recordScrollback: (runId, processId, stream) =>
      run(runId)(client.recordScrollback(runId, processId, stream)),
    runChanges: (runId) => run(runId)(client.runChanges(runId)),
  };
};

/** `SealantProcesses` under the rule (`WorkspaceCaller`). */
export const processesByWorkspaceCreator = (
  client: SealantProcessesShape,
  caller: WorkspaceCaller["Service"],
): SealantProcessesShape => {
  const look = caller.observe;
  const act = caller.act;
  return {
    // Acting: lent only while both people may work there, refused otherwise.
    openSession: (workspaceId, argv, options) =>
      act(workspaceId)(client.openSession(workspaceId, argv, options)),
    forwardUdp: (workspaceId, port, host) =>
      act(workspaceId)(client.forwardUdp(workspaceId, port, host)),
    // A dial's target is read under the act rule; every forward opened on it is that dial's.
    forwardTarget: (workspaceId) => act(workspaceId)(client.forwardTarget(workspaceId)),
    // Addressed by a PTY id alone, which this cannot place: callers name the workspace
    // (`WorkspaceCaller.observe`), as the process logs route does.
    sessionOutput: (sessionId, options) => client.sessionOutput(sessionId, options),
    // A session read, attached to or hung up as its workspace's creator.
    sessionStatus: (workspaceId, sessionId) =>
      look(workspaceId)(client.sessionStatus(workspaceId, sessionId)),
    attachSession: (workspaceId, sessionId, options) =>
      look(workspaceId)(client.attachSession(workspaceId, sessionId, options)),
    sessionOutputStream: (workspaceId, sessionId, options) =>
      caller.observeStream(workspaceId)(
        client.sessionOutputStream(workspaceId, sessionId, options),
      ),
    // Input reaches a process that already exists: an act, lent only while both may work there.
    writeSession: (workspaceId, sessionId, data) =>
      act(workspaceId)(client.writeSession(workspaceId, sessionId, data)),
    closeSession: (workspaceId, sessionId) =>
      look(workspaceId)(client.closeSession(workspaceId, sessionId)),
    execSync: (workspaceId, argv, options) =>
      act(workspaceId)(client.execSync(workspaceId, argv, options)),
    exec: (workspaceId, argv, options) => act(workspaceId)(client.exec(workspaceId, argv, options)),
    diffCommits: (workspaceId, base, head) =>
      act(workspaceId)(client.diffCommits(workspaceId, base, head)),
  };
};

/** `SealantControlPlane` under the rule (`WorkspaceCaller`). */
export const controlPlaneByWorkspaceCreator = (
  client: SealantControlPlaneShape,
  _caller: WorkspaceCaller["Service"],
): SealantControlPlaneShape => {
  return {
    // The asker's own login (ADR 0008): never borrowed.
    inferenceRespond: (options) => client.inferenceRespond(options),
    connectionCheck: () => client.connectionCheck(),
    resolveWorkspacePackage: (packageName, os) => client.resolveWorkspacePackage(packageName, os),
  };
};

/** The whole platform under the rule, for a caller that holds one person's client whole. */
export const byWorkspaceCreator = (
  client: SealantClientShape,
  caller: WorkspaceCaller["Service"],
): SealantClientShape => ({
  ...workspacesByWorkspaceCreator(client, caller),
  ...workspaceAccessByWorkspaceCreator(client, caller),
  ...capturesByWorkspaceCreator(client, caller),
  ...runsByWorkspaceCreator(client, caller),
  ...processesByWorkspaceCreator(client, caller),
  ...controlPlaneByWorkspaceCreator(client, caller),
});

/*
 * The platform services every part of the server reaches the platform through, under the rule: the
 * principal's own services (`PrincipalSealant*`), with every call about a workspace made as its
 * creator for whoever may work there. The only readers of `PrincipalSealant*`.
 */
export const SealantWorkspacesByWorkspaceCreator: Layer.Layer<
  SealantWorkspaces,
  never,
  PrincipalSealantWorkspaces | WorkspaceCaller
> = Layer.effect(
  SealantWorkspaces,
  Effect.gen(function* () {
    return workspacesByWorkspaceCreator(yield* PrincipalSealantWorkspaces, yield* WorkspaceCaller);
  }),
);

export const SealantWorkspaceAccessByWorkspaceCreator: Layer.Layer<
  SealantWorkspaceAccess,
  never,
  PrincipalSealantWorkspaceAccess | WorkspaceCaller
> = Layer.effect(
  SealantWorkspaceAccess,
  Effect.gen(function* () {
    return workspaceAccessByWorkspaceCreator(
      yield* PrincipalSealantWorkspaceAccess,
      yield* WorkspaceCaller,
    );
  }),
);

export const SealantCapturesByWorkspaceCreator: Layer.Layer<
  SealantCaptures,
  never,
  PrincipalSealantCaptures | WorkspaceCaller
> = Layer.effect(
  SealantCaptures,
  Effect.gen(function* () {
    return capturesByWorkspaceCreator(yield* PrincipalSealantCaptures, yield* WorkspaceCaller);
  }),
);

export const SealantRunsByWorkspaceCreator: Layer.Layer<
  SealantRuns,
  never,
  PrincipalSealantRuns | WorkspaceCaller
> = Layer.effect(
  SealantRuns,
  Effect.gen(function* () {
    return runsByWorkspaceCreator(yield* PrincipalSealantRuns, yield* WorkspaceCaller);
  }),
);

export const SealantProcessesByWorkspaceCreator: Layer.Layer<
  SealantProcesses,
  never,
  PrincipalSealantProcesses | WorkspaceCaller
> = Layer.effect(
  SealantProcesses,
  Effect.gen(function* () {
    return processesByWorkspaceCreator(yield* PrincipalSealantProcesses, yield* WorkspaceCaller);
  }),
);

export const SealantControlPlaneByWorkspaceCreator: Layer.Layer<
  SealantControlPlane,
  never,
  PrincipalSealantControlPlane | WorkspaceCaller
> = Layer.effect(
  SealantControlPlane,
  Effect.gen(function* () {
    return controlPlaneByWorkspaceCreator(
      yield* PrincipalSealantControlPlane,
      yield* WorkspaceCaller,
    );
  }),
);

/** Every platform service under the rule (`Sealant*ByWorkspaceCreator`). */
export const SealantPlatformByWorkspaceCreator: Layer.Layer<
  SealantPlatformServices,
  never,
  PrincipalSealantPlatformServices | WorkspaceCaller
> = Layer.mergeAll(
  SealantWorkspacesByWorkspaceCreator,
  SealantWorkspaceAccessByWorkspaceCreator,
  SealantCapturesByWorkspaceCreator,
  SealantRunsByWorkspaceCreator,
  SealantProcessesByWorkspaceCreator,
  SealantControlPlaneByWorkspaceCreator,
);
