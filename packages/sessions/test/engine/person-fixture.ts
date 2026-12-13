import { linuxLoginNameOf } from "@mend/db";
import {
  PersonLayoutPlatform,
  type PersonLogin,
  type SealantClientShape,
  SealantPlatformError,
  SealantPrincipal,
  type SealantPrincipalValue,
  type SealantPlatformServices,
} from "@mend/sealant";
import { sealantPlatform, sealantPlatformFrom } from "@mend/sealant/test-client";
import { MendKeys } from "@mend/store";
import { Deferred, Effect, Layer, Stream } from "effect";

// ─── per-person harness homes (docs/adr/0016) ─────────────────────────────

/** Second member account used by the person-engine scenarios. */
export const MARIA = "user-maria";

/** A prepare that made the launcher (`user-fixture`) and nobody else, as a fresh head does. */
export const LAYOUT_READY = `mend-layout probed\nmend-layout made ${linuxLoginNameOf("user-fixture")}\nmend-layout ready\n`;

/** The executor's first exec, carrying the layout's probe (a person's home exec carries none). */
export const isPrepare = (argv: ReadonlyArray<string>) =>
  (argv[2] ?? "").includes("layout_missing=0");

/** Every exec whose script carries the layout's own lines answers with `stdout`. */
export const answerLayout =
  (stdout: string) =>
  (argv: ReadonlyArray<string>): { exitCode: number; stdout: string; stderr: string } | undefined =>
    argv[0] === "sh" && isPrepare(argv) ? { exitCode: 0, stdout, stderr: "" } : undefined;

/** Shared personPlatform fixture for engine scenarios. */
export const personPlatform = (
  calls: Array<string>,
  report: { readonly person?: boolean | null; readonly missing?: ReadonlyArray<string> } = {},
  /**
   * The platform applies dotfiles as a person (`dotfiles.apply`, sealant#334): each person's
   * `install.sh` ends when their `bootstrapEnds` does; null runs none.
   */
  dotfiles?: {
    readonly bootstrapEnds: (user: string) => Deferred.Deferred<number> | null;
  },
  /** Each person's own login for a provider, as sealant says it stands; `active` unless said. */
  logins?: (accountId: string) => PersonLogin,
  /** A login write sealant does not complete (it did not answer). */
  postFails?: (onBehalfOf: string, home: string) => boolean,
  /** What the control plane says of itself, asked each time; it can run per person unless said. */
  controlPlane?: () => string | null,
  /** sealant runs a workspace's SSH sessions as a user (`features.workspaceSshUser`); yes unless said. */
  sshUserReported = true,
  /** sealant's answer to each `sshAsRoot`: taken unless said. */
  sshUserTaken: () => boolean = () => true,
  /** Whether the launcher's person binding is made in sealant: yes unless said. */
  personBound = true,
): Layer.Layer<PersonLayoutPlatform> =>
  Layer.succeed(PersonLayoutPlatform, {
    dotfilesUser: dotfiles !== undefined,
    controlPlaneObstacle: Effect.sync(() => controlPlane?.() ?? null),
    sshUser: Effect.succeed(sshUserReported),
    sshAsOwnerFor: () =>
      Effect.succeed(!sshUserReported ? "not-taken" : personBound ? "yes" : "unbound"),
    sshAsRoot: () =>
      Effect.sync(() => {
        calls.push("ssh-user:root");
        return sshUserTaken();
      }),
    workspaceProcessUser: () => Effect.succeed("supported"),
    // sealant 0.39.0-next.696 (sealant#333): the map rides the capture source, as the live layer does.
    withOwnerMap: (options, map) =>
      options.source?.kind === "capture"
        ? { ...options, source: { ...options.source, ownerMap: map } }
        : options,
    sealantUserOf: (accountId) => Effect.succeed(accountId),
    imageReport: () =>
      Effect.succeed({
        digest: "sha256:img",
        runtime: "docker",
        person: report.person ?? null,
        missing: report.missing ?? [],
      }),
    loginOf: (accountId) =>
      Effect.sync(() => {
        calls.push(`login:${accountId}`);
        return logins?.(accountId) ?? { _tag: "active" };
      }),
    loginIsKey: () => Effect.succeed(false),
    loginTokenState: () => Effect.succeed(null),
    postCredentials: (_workspace, input) =>
      Effect.suspend(() => {
        calls.push(`post:${input.onBehalfOf}:${input.home}`);
        return postFails?.(input.onBehalfOf, input.home) === true
          ? Effect.fail(
              new SealantPlatformError({
                code: "control_plane_unavailable",
                status: 503,
                // A sentence, as Codex's own refusals are: the session line must not double its stop.
                message: "sealant did not answer.",
                cause: null,
              }),
            )
          : Effect.succeed({ skipped: [], placed: {} });
      }),
    deleteCredentials: (_workspace, input) =>
      Effect.sync(() => {
        calls.push(`delete:${input.home}`);
      }),
    listCredentials: () =>
      Effect.sync(() => {
        calls.push("list");
        return [];
      }),
    applyDotfiles: (_workspace, input) =>
      Effect.sync(() => {
        calls.push(`dotfiles:${input.user.name}:${input.home}`);
        const ends = dotfiles?.bootstrapEnds(input.user.name) ?? null;
        return {
          bootstrap:
            ends === null
              ? null
              : {
                  ended: Deferred.await(ends).pipe(Effect.map((exitCode) => ({ exitCode }))),
                },
        };
      }),
  });

// ─── git and Mend identity per process (docs/adr/0016, decision 4) ─────────

/** Each account's own Mend key, and who asked for one. */
export const perAccountKeys = (asked: Array<string>): Layer.Layer<MendKeys> =>
  Layer.succeed(MendKeys, {
    ensure: (userId) =>
      Effect.sync(() => {
        asked.push(String(userId));
        return {
          publicKey: `ssh-ed25519 ${userId}`,
          fingerprint: `256 SHA256:${userId}`,
          privateKeyPath: `/keys/${userId}`,
        };
      }),
    read: () => Effect.succeed(null),
  });

/** Whose principal a platform call is made under, as `workspacesPerOwner` records it. */
const userOf = (principal: SealantPrincipalValue) =>
  principal.kind === "none" ? "none" : principal.userId;

/**
 * The platform as sealant serves it to more than one person (`MEND_TENANCY=multi`, each Mend user its
 * own Sealant user): a workspace, its interactive sessions and their runs belong to the Sealant
 * user who created the workspace, and every call about them by anyone else is a 404, as
 * `GET /v1/workspaces/<id>` answered the joiner on alpha. Every call is judged by the principal it is
 * made under, as sealant judges a call by the owner it names. Every judged call lands in `seen` as
 * `<user>:<found|404>`, and in `calls` as `<method> <user>:<found|404>`.
 */
export const workspacesPerOwner = (
  inner: Layer.Layer<SealantPlatformServices>,
  seen: Array<string>,
  calls: Array<string> = [],
  ptys: {
    /** Every PTY the platform closed, by id: what a test reads to see a process really ended. */
    readonly closed?: Set<string>;
    /** While true, closing a PTY fails the way a platform that does not answer does. */
    readonly closeFails?: () => boolean;
    /** A defective lookup in one concurrent Stop must not interrupt the others. */
    readonly getSessionDefect?: (ptyId: string) => boolean;
  } = {},
): Layer.Layer<SealantPlatformServices> =>
  sealantPlatformFrom(
    Effect.map(sealantPlatform, (client): SealantClientShape => {
      const owners = new Map<string, string>();
      const runOwners = new Map<string, string>();
      const ptyOwners = new Map<string, string>();
      const notFound = new SealantPlatformError({
        code: "WorkspaceNotFoundError",
        status: 404,
        message: "workspace not found",
        cause: null,
      });
      const judge = (
        method: string,
        owner: string | undefined,
        principal: SealantPrincipalValue,
      ) => {
        const found = owner === undefined || owner === userOf(principal);
        const entry = `${userOf(principal)}:${found ? "found" : "404"}`;
        seen.push(entry);
        calls.push(`${method} ${entry}`);
        return found;
      };
      const guarded = <A, R = never>(
        method: string,
        ownerOf: () => string | undefined,
        call: () => Effect.Effect<A, SealantPlatformError, R>,
      ): Effect.Effect<A, SealantPlatformError, R> =>
        Effect.flatMap(SealantPrincipal, (principal) =>
          judge(method, ownerOf(), principal) ? call() : Effect.fail(notFound),
        );
      const guardedStream = <A>(
        method: string,
        ownerOf: () => string | undefined,
        call: () => Stream.Stream<A, SealantPlatformError>,
      ): Stream.Stream<A, SealantPlatformError> =>
        Stream.unwrap(
          Effect.map(SealantPrincipal, (principal) =>
            judge(method, ownerOf(), principal) ? call() : Stream.fail(notFound),
          ),
        );
      const ofWorkspace = (id: string) => () => owners.get(id);
      const ofRun = (id: string) => () => runOwners.get(id);
      return {
        createWorkspace: (options, launch, watch) =>
          Effect.flatMap(SealantPrincipal, (principal) =>
            client
              .createWorkspace(options, launch, watch)
              .pipe(
                Effect.tap((workspace) =>
                  Effect.sync(() => owners.set(workspace.id, userOf(principal))),
                ),
              ),
          ),
        findWorkspaceByKey: (key) => client.findWorkspaceByKey(key),
        fenceWorkspaceCreate: (key) => client.fenceWorkspaceCreate(key),
        workspaceStatus: (id) =>
          guarded("workspaceStatus", ofWorkspace(id), () => client.workspaceStatus(id)),
        restartWorkspace: (id) =>
          guarded("restartWorkspace", ofWorkspace(id), () => client.restartWorkspace(id)),
        launchProgress: (id) =>
          guarded("launchProgress", ofWorkspace(id), () => client.launchProgress(id)),
        workspaceProcessUser: (id) =>
          guarded("workspaceProcessUser", ofWorkspace(id), () => client.workspaceProcessUser(id)),
        sshAsRoot: (id) => guarded("sshAsRoot", ofWorkspace(id), () => client.sshAsRoot(id)),
        putCredentials: (id, options) =>
          guarded("putCredentials", ofWorkspace(id), () => client.putCredentials(id, options)),
        releaseCredentials: (id, home) =>
          guarded("releaseCredentials", ofWorkspace(id), () => client.releaseCredentials(id, home)),
        listCredentials: (id) =>
          guarded("listCredentials", ofWorkspace(id), () => client.listCredentials(id)),
        applyDotfiles: (id, options) =>
          guarded("applyDotfiles", ofWorkspace(id), () => client.applyDotfiles(id, options)),
        readRun: (runId) => guarded("readRun", ofRun(runId), () => client.readRun(runId)),
        runHarness: (workspaceId, harness, prompt, options) =>
          guarded("runHarness", ofWorkspace(workspaceId), () =>
            client.runHarness(workspaceId, harness, prompt, options),
          ),
        startHarness: (workspaceId, harness, prompt, options) =>
          guarded("startHarness", ofWorkspace(workspaceId), () =>
            client.startHarness(workspaceId, harness, prompt, options),
          ),
        waitRun: (runId, options) =>
          guarded("waitRun", ofRun(runId), () => client.waitRun(runId, options)),
        openSession: (workspaceId, argv, options) =>
          guarded("openSession", ofWorkspace(workspaceId), () =>
            client.openSession(workspaceId, argv, options).pipe(
              Effect.tap((pty) =>
                Effect.sync(() => {
                  const owner = owners.get(workspaceId);
                  if (owner === undefined) return;
                  runOwners.set(pty.runId, owner);
                  ptyOwners.set(pty.id, owner);
                }),
              ),
            ),
          ),
        forwardUdp: (workspaceId, port, host) =>
          guarded("forwardUdp", ofWorkspace(workspaceId), () =>
            client.forwardUdp(workspaceId, port, host),
          ),
        forwardTarget: (workspaceId) =>
          guarded("forwardTarget", ofWorkspace(workspaceId), () =>
            client.forwardTarget(workspaceId),
          ),
        stopWorkspace: (workspaceId, options) =>
          guarded("stopWorkspace", ofWorkspace(workspaceId), () =>
            client.stopWorkspace(workspaceId, options),
          ),
        launchedRuntime: (workspaceId) =>
          guarded("launchedRuntime", ofWorkspace(workspaceId), () =>
            client.launchedRuntime(workspaceId),
          ),
        runtimeResourceId: (workspaceId, launchId) =>
          guarded("runtimeResourceId", ofWorkspace(workspaceId), () =>
            client.runtimeResourceId(workspaceId, launchId),
          ),
        executorScope: (workspaceId) =>
          guarded("executorScope", ofWorkspace(workspaceId), () =>
            client.executorScope(workspaceId),
          ),
        captureDrain: (workspaceId) =>
          guarded("captureDrain", ofWorkspace(workspaceId), () => client.captureDrain(workspaceId)),
        captureFlush: (workspaceId, kind) =>
          guarded("captureFlush", ofWorkspace(workspaceId), () =>
            client.captureFlush(workspaceId, kind),
          ),
        captureStatus: (workspaceId) =>
          guarded("captureStatus", ofWorkspace(workspaceId), () =>
            client.captureStatus(workspaceId),
          ),
        captureReplan: (workspaceId, options) =>
          guarded("captureReplan", ofWorkspace(workspaceId), () =>
            client.captureReplan(workspaceId, options),
          ),
        runtimeDeadline: (workspaceId) =>
          guarded("runtimeDeadline", ofWorkspace(workspaceId), () =>
            client.runtimeDeadline(workspaceId),
          ),
        bootedImage: (workspaceId) =>
          guarded("bootedImage", ofWorkspace(workspaceId), () => client.bootedImage(workspaceId)),
        expireWorkspace: (workspaceId, ttlSeconds) =>
          guarded("expireWorkspace", ofWorkspace(workspaceId), () =>
            client.expireWorkspace(workspaceId, ttlSeconds),
          ),
        applyNetworkPolicy: (workspaceId, options) =>
          client.applyNetworkPolicy(workspaceId, options),
        revokeAccess: (workspaceId, options) => client.revokeAccess(workspaceId, options),
        sessionOutput: (sessionId, options) =>
          guarded(
            "sessionOutput",
            () => ptyOwners.get(sessionId),
            () => client.sessionOutput(sessionId, options),
          ),
        sessionStatus: (workspaceId, sessionId) =>
          guarded("sessionStatus", ofWorkspace(workspaceId), () =>
            client.sessionStatus(workspaceId, sessionId),
          ),
        attachSession: (workspaceId, sessionId, options) =>
          Effect.flatMap(SealantPrincipal, (principal) =>
            judge("attachSession", owners.get(workspaceId), principal)
              ? client.attachSession(workspaceId, sessionId, options)
              : Effect.fail(notFound),
          ),
        sessionOutputStream: (workspaceId, sessionId, options) =>
          Stream.unwrap(
            Effect.map(SealantPrincipal, (principal) =>
              judge("sessionOutputStream", owners.get(workspaceId), principal)
                ? client.sessionOutputStream(workspaceId, sessionId, options)
                : Stream.fail(notFound),
            ),
          ),
        writeSession: (workspaceId, sessionId, data) =>
          guarded("writeSession", ofWorkspace(workspaceId), () =>
            client.writeSession(workspaceId, sessionId, data),
          ),
        // sealant's close of a process: refused while `closeFails`, a defect when the test injects
        // one, else recorded and passed on.
        closeSession: (workspaceId, sessionId) =>
          guarded("closeSession", ofWorkspace(workspaceId), () =>
            ptys.getSessionDefect?.(sessionId) === true
              ? Effect.die("injected process lookup defect")
              : ptys.closeFails?.() === true
                ? Effect.fail(
                    new SealantPlatformError({
                      code: "control_plane_unavailable",
                      status: 503,
                      message: "the control plane did not answer",
                      cause: null,
                    }),
                  )
                : Effect.sync(() => ptys.closed?.add(sessionId)).pipe(
                    Effect.andThen(client.closeSession(workspaceId, sessionId)),
                  ),
          ),
        exec: (workspaceId, argv, options) =>
          guarded("exec", ofWorkspace(workspaceId), () => client.exec(workspaceId, argv, options)),
        execSync: (workspaceId, argv, options) =>
          guarded("execSync", ofWorkspace(workspaceId), () =>
            client.execSync(workspaceId, argv, options),
          ),
        bindWorkspace: (workspaceId, options) =>
          guarded("bindWorkspace", ofWorkspace(workspaceId), () =>
            client.bindWorkspace(workspaceId, options),
          ),
        diffCommits: (workspaceId, base, head) =>
          guarded("diffCommits", ofWorkspace(workspaceId), () =>
            client.diffCommits(workspaceId, base, head),
          ),
        inferenceRespond: (options) => client.inferenceRespond(options),
        recordStream: (runId, options) =>
          guardedStream("recordStream", ofRun(runId), () => client.recordStream(runId, options)),
        recordTimeline: (runId, options) =>
          guardedStream("recordTimeline", ofRun(runId), () =>
            client.recordTimeline(runId, options),
          ),
        recordCommands: (runId) =>
          guarded("recordCommands", ofRun(runId), () => client.recordCommands(runId)),
        recordAudit: (runId) =>
          guarded("recordAudit", ofRun(runId), () => client.recordAudit(runId)),
        recordScrollback: (runId, processId, stream) =>
          guarded("recordScrollback", ofRun(runId), () =>
            client.recordScrollback(runId, processId, stream),
          ),
        runChanges: (runId) => guarded("runChanges", ofRun(runId), () => client.runChanges(runId)),
        connectionCheck: () => client.connectionCheck(),
        resolveWorkspacePackage: (packageName, targetOs) =>
          client.resolveWorkspacePackage(packageName, targetOs),
      };
    }),
  ).pipe(Layer.provide(inner));
