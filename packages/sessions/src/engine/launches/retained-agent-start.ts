import { nativeBootstrapArgv } from "@mend/agent-protocol";
import {
  SessionProcessesRepo,
  SessionExecutorsRepo,
  SessionLaunchRecordsRepo,
  SessionRunsRepo,
  SessionHistoryRepo,
  SharedConversationsRepo,
  UserDotfilesRepo,
  SessionRepositoriesRepo,
} from "@mend/db";
import {
  SessionProcessId,
  SessionId,
  SealantWorkspaceId,
  SealantRunId,
  imageHasScreen,
} from "@mend/domain";
import { withPermissionDefaults } from "@mend/domain/workbench";
import type { SessionProcess } from "@mend/domain/workbench";
import { SealantClient } from "@mend/sealant";
import { Effect, Option, Cause, Context, Layer } from "effect";

import { withClaudeSessionId } from "../../claude-settings.ts";
import { withCodexLogin } from "../../codex-login.ts";
import { conversationArgv, isConversationHarness } from "../../conversation-home.ts";
import { withCodexMemoryOff, withHarnessSetup, launchesCodex } from "../../harness-seeds.ts";
import { PersonalMcp, mcpPersonOf } from "../../mend-mcp/personal.ts";
import { personalPlaceOf, SHARED_PLACE } from "../../person-readers.ts";
import { onScreenPath, screenEnvOf } from "../../screen/script.ts";
import { ExecutorIdentity } from "../capture/executor-identity.ts";
import { SessionGates } from "../capture/session-gates.ts";
import { ProcessWatch } from "../drains/process-watch.ts";
import { neverShared } from "../executors.ts";
import { AgentMemoryReads } from "../executors/agent-memory-reads.ts";
import { CapturedHomes } from "../executors/captured-homes.ts";
import { ExecutorLayouts } from "../executors/layouts.ts";
import { SessionRunWrites } from "../executors/session-runs.ts";
import { SessionPrincipals } from "../principals.ts";
import { ConversationCarries } from "../provisioning/conversation-carry.ts";
import { ConversationStarts } from "../provisioning/conversation-start.ts";
import type { ConversationStartsShape } from "../provisioning/conversation-start.ts";
import { DotfilesBootstraps } from "../provisioning/dotfiles-bootstraps.ts";
import type { DotfilesBootstrapsShape } from "../provisioning/dotfiles-bootstraps.ts";
import { LaunchSteps } from "../provisioning/launch-steps.ts";
import type { LaunchStepsShape } from "../provisioning/launch-steps.ts";
import { NativeHistories } from "../provisioning/native-histories.ts";
import type { NativeHistoriesShape } from "../provisioning/native-histories.ts";
import { PersonalMcpDelivery } from "../provisioning/personal-mcp.ts";
import type { PersonalMcpDeliveryShape } from "../provisioning/personal-mcp.ts";
import { WorkspaceFiles } from "../provisioning/workspace-files.ts";
import { LaunchRefusedError } from "../refusals.ts";
import { SessionWords } from "../session-words.ts";
import { failureWords, onFailureOrDefect, untilRecorded } from "../unrecorded.ts";
import { ProcessExits } from "../workspace-services/process-exits.ts";
import {
  type LaunchPlan,
  type RetainedLaunch,
  interactiveShellArgv,
  launchModeOf,
  launchOpenOptions,
  withHarnessBootstrap,
} from "./launch-plan.ts";
import {
  type PreparedRetainedExecutor,
  type RetainedLaunchError,
  retainedSettles,
} from "./retained-executor-prep.ts";
import type { LaunchRecords } from "./supervision.ts";
import { LaunchSupervision } from "./supervision.ts";

/** A retained launch's agent, started and recorded: what the launch does with it next. */
export interface StartedRetainedAgent {
  /** opencode's conversations before it started; null when none were read. */
  readonly opencodeAtLaunch: ReadonlyArray<string> | null;
  readonly personal: Effect.Success<ReturnType<PersonalMcpDeliveryShape["personalMcpFor"]>>;
  readonly bootstrapWaited: Effect.Success<ReturnType<DotfilesBootstrapsShape["awaitBootstrap"]>>;
  /** The take on a once-shared conversation the process runs in; null outside one. */
  readonly inConversation: Effect.Success<
    ReturnType<ConversationStartsShape["startInConversation"]>
  > | null;
  readonly nativeBootstrap: Effect.Success<ReturnType<NativeHistoriesShape["prepareNativeFork"]>>;
  readonly importedDelivery: Effect.Success<
    ReturnType<ConversationStartsShape["prepareImportedConversation"]>
  >;
  readonly records: LaunchRecords;
  readonly onScreen: Effect.Success<ReturnType<LaunchStepsShape["displayOfLaunch"]>>;
  readonly pty: Effect.Success<ReturnType<SealantClient["Service"]["openSession"]>>;
  readonly sealantRunId: SealantRunId;
  readonly agentProcess: SessionProcess;
}

/** A retained launch's agent: its argv shaped, its conversation taken, its process opened and recorded. */
export interface RetainedAgentStartsShape {
  /**
   * The agent's argv and home in the readied executor (logins, memory, MCP servers, a
   * once-shared conversation's home, a native fork or an imported conversation), the PTY opened
   * as the person it runs as, and its process row recorded with the run and the take's fence.
   */
  readonly start: (
    sessionId: SessionId,
    plan: LaunchPlan,
    retained: RetainedLaunch,
    prepared: PreparedRetainedExecutor,
  ) => Effect.Effect<StartedRetainedAgent, RetainedLaunchError>;
}

export class RetainedAgentStarts extends Context.Service<
  RetainedAgentStarts,
  RetainedAgentStartsShape
>()("@mend/sessions/engine/launches/RetainedAgentStarts") {
  static readonly make: Effect.Effect<
    RetainedAgentStartsShape,
    never,
    | LaunchSupervision
    | SealantClient
    | SessionExecutorsRepo
    | SessionLaunchRecordsRepo
    | UserDotfilesRepo
    | SessionRunsRepo
    | SessionProcessesRepo
    | SessionHistoryRepo
    | SessionRepositoriesRepo
    | SharedConversationsRepo
    | SessionPrincipals
    | SessionWords
    | SessionGates
    | ExecutorIdentity
    | ExecutorLayouts
    | SessionRunWrites
    | CapturedHomes
    | AgentMemoryReads
    | WorkspaceFiles
    | ConversationCarries
    | ConversationStarts
    | NativeHistories
    | PersonalMcpDelivery
    | DotfilesBootstraps
    | LaunchSteps
    | ProcessExits
    | ProcessWatch
  > = Effect.gen(function* () {
    const { launchRecords } = yield* LaunchSupervision;
    const sealant = yield* SealantClient;
    const sessionExecutors = yield* SessionExecutorsRepo;
    const sessionLaunchRecords = yield* SessionLaunchRecordsRepo;
    const userDotfilesRepo = yield* UserDotfilesRepo;
    const sessionRuns = yield* SessionRunsRepo;
    const processes = yield* SessionProcessesRepo;
    const history = yield* SessionHistoryRepo;
    const sessionRepositories = yield* SessionRepositoriesRepo;
    // Per-person harness homes (docs/adr/0016), `MEND_HARNESS_LAYOUT=person` unless the operator
    // opts out: with `MEND_HARNESS_LAYOUT=shared` and no worktree recorded `person`, a launch
    // reads one row here and runs as before.
    const harnessLayouts = yield* SharedConversationsRepo;
    const { capture } = yield* SessionPrincipals;
    const { resourceEnvOf } = yield* SessionWords;
    const { refuseIfStoppedDuringLaunch } = yield* SessionGates;
    const { executorLaunchIdOf } = yield* ExecutorIdentity;
    const { bindConversationProcess } = yield* ExecutorLayouts;
    const { createSessionRun } = yield* SessionRunWrites;
    const { opencodeLaunchSnapshot } = yield* CapturedHomes;
    const { liveHomeOwnerOf } = yield* AgentMemoryReads;
    const { appendWorkspaceNote } = yield* WorkspaceFiles;
    const { withholdCodexThreads } = yield* ConversationCarries;
    const {
      withClaudeSettings,
      conversationOf,
      undeliveredImportOf,
      startInConversation,
      prepareImportedConversation,
    } = yield* ConversationStarts;
    const { prepareNativeFork } = yield* NativeHistories;
    const { personalMcpFor } = yield* PersonalMcpDelivery;
    const { awaitBootstrap } = yield* DotfilesBootstraps;
    const { displayOfLaunch } = yield* LaunchSteps;
    const { closeProcessPty } = yield* ProcessExits;
    const { settleSession, endBrokenStart } = yield* ProcessWatch;

    const start = Effect.fn("RetainedAgentStarts.start")(function* (
      sessionId: SessionId,
      plan: LaunchPlan,
      retained: RetainedLaunch,
      prepared: PreparedRetainedExecutor,
    ) {
      const handOver = retained.handOver ?? null;
      const {
        argv,
        nativeImport,
        launchCorrelationId,
        resumeId: providerSessionId,
        protocolStart,
      } = plan;
      const {
        session,
        project,
        worktree,
        workspace,
        interactiveShell,
        sender,
        personStart,
        executorOwner,
      } = prepared;
      const startAs = personStart;
      const { settleUnlessHandedOver } = retainedSettles(settleSession, sessionId, handOver);
      const shapedArgv = interactiveShell ? interactiveShellArgv(session.workspaceImage) : argv;
      // A Codex in a home that is not the launcher's (a join) touches no thread's memory mode:
      // the home owner's selection stands. It starts with its memory off and makes no thread
      // anyone's Codex will summarise. In a person executor every home is its person's own.
      // Decided on what runs, not the harness's name: a `mend run -- codex` is a Codex too.
      const ownHome =
        personStart !== null ||
        capture === null ||
        !launchesCodex(shapedArgv) ||
        (session.ownerUserId !== null &&
          (yield* liveHomeOwnerOf(session, SealantWorkspaceId.make(workspace.id))) ===
            session.ownerUserId);
      const codexMemoryOn =
        personStart !== null ||
        (ownHome && (yield* withholdCodexThreads(session, workspace, shapedArgv, [])));
      const claudePin =
        protocolStart === null
          ? withClaudeSessionId(shapedArgv, crypto.randomUUID())
          : { argv: shapedArgv, providerSessionId: null };
      const memoryShapedArgv = withCodexLogin(
        yield* withClaudeSettings(
          session,
          codexMemoryOn ? claudePin.argv : withCodexMemoryOff(claudePin.argv, { join: !ownHome }),
          personStart === null ? null : sender,
          protocolStart === null,
          personStart?.logins.claude,
        ),
        personStart?.logins.codex,
      );
      // opencode's conversations as they stand before it starts: what it starts afterwards is its
      // own (`opencodeConversationOf`). Read now, before the harness can write a new one.
      const opencodeAtLaunch =
        session.harness === "opencode" && !interactiveShell && protocolStart === null
          ? yield* opencodeLaunchSnapshot(
              session,
              project.storePath,
              workspace,
              personStart !== null && session.ownerUserId !== null
                ? personalPlaceOf(session.ownerUserId)
                : SHARED_PLACE,
            ).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("session engine: opencode launch snapshot not read").pipe(
                  Effect.annotateLogs({ sessionId, cause: Cause.pretty(cause) }),
                  Effect.as(null),
                ),
              ),
            )
          : null;
      const personRunsAs = personStart === null ? null : (sender ?? session.ownerUserId);
      const personal =
        interactiveShell || plan.role !== "agent"
          ? { mcp: PersonalMcp.none("not an agent"), words: null }
          : yield* personalMcpFor({
              session,
              workspace,
              harness: session.harness,
              person: mcpPersonOf({
                runsAs: personRunsAs,
                holder: executorOwner,
                sessionOwner: session.ownerUserId,
                onceShared: !neverShared(session),
                terminal: protocolStart === null,
              }),
              as:
                personStart === null || personRunsAs === null
                  ? null
                  : { accountId: personRunsAs, user: personStart.user },
            });
      const launchedArgv =
        protocolStart === null
          ? withHarnessBootstrap(session.harness, memoryShapedArgv, {
              captured: capture !== null,
              person: personStart !== null,
              mcp: personal.mcp,
            })
          : withHarnessSetup(session.harness, memoryShapedArgv, {
              captured: capture !== null,
              person: personStart !== null,
              mcp: personal.mcp,
            });
      // A person's `install.sh` at their first process here: their agent starts beside it,
      // unless they turned on "Start my agents after install.sh" (docs/adr/0016, decision 11).
      const bootstrapWaited = yield* awaitBootstrap(
        personStart?.delivered?.bootstrap ?? null,
        session.ownerUserId === null
          ? Effect.succeed(false)
          : userDotfilesRepo.startAgentsAfterInstall(session.ownerUserId),
      );
      // A once-shared conversation's agent starts in its conversation home, as its sender,
      // in the neutral context (docs/adr/0016, decision 6).
      // A terminal agent of a once-shared session (a takeover) continues it there too, under
      // the same one-live-process take (review of mend#572, P2-3).
      const replacement = yield* history.nativeBinding?.(session.id) ?? Effect.succeed(null);
      const executorLaunch =
        (personStart === null && replacement === null) ||
        interactiveShell ||
        !isConversationHarness(session.harness)
          ? null
          : yield* executorLaunchIdOf(session, SealantWorkspaceId.make(workspace.id));
      const conversation =
        executorLaunch === null
          ? null
          : yield* conversationOf(session, executorLaunch, protocolStart === null);
      // Its files reach the home only after the hand-over below, so the hand-over starts fresh.
      const pendingImport = interactiveShell ? null : yield* undeliveredImportOf(session);
      const inConversation =
        conversation === null || executorLaunch === null || sender === null
          ? null
          : yield* startInConversation({
              session,
              workspace,
              launchId: executorLaunch,
              conversation,
              sender,
              personEnv: personStart?.env ?? {},
              providerSessionId: pendingImport !== null ? null : providerSessionId,
              model: protocolStart?.model ?? null,
              stop: handOver?.stop ?? null,
              replacing: handOver?.replacing ?? null,
              ...(handOver?.beforeStop === undefined ? {} : { beforeStop: handOver.beforeStop }),
            }).pipe(
              onFailureOrDefect((cause) => {
                const error = Option.getOrUndefined(Cause.findErrorOption(cause));
                return settleUnlessHandedOver(
                  error instanceof LaunchRefusedError && error.reason === "person-login"
                    ? `launch refused · ${error.message}`
                    : `resume failed: ${failureWords(cause)}`,
                ).pipe(
                  Effect.ignore({
                    log: "Warn",
                    message: "session engine: settle unless handed over failed; skipped",
                  }),
                );
              }),
            );
      const releaseRetainedTake = Effect.suspend(() =>
        inConversation === null || inConversation.fence === null
          ? Effect.void
          : harnessLayouts.releaseConversation(sessionId, { fence: inConversation.fence }),
      );
      // A hand-over outside a conversation home (none should reach here): the old process
      // still stops before the next one starts, never beside it.
      if (handOver !== null && inConversation === null) yield* handOver.stop;
      const homeArgv =
        conversation === null || inConversation === null
          ? launchedArgv
          : conversationArgv({
              harness: conversation.harness,
              argv:
                protocolStart === null
                  ? withPermissionDefaults(session.harness, claudePin.argv)
                  : shapedArgv,
              resumePath: inConversation.resumePath,
              terminal: protocolStart === null,
              login: inConversation.login,
              mcp: personal.mcp,
            });
      const nativeBootstrap = yield* prepareNativeFork(
        session,
        workspace,
        protocolStart !== null,
        conversation?.owner ?? null,
        inConversation?.resumePath ?? null,
      ).pipe(Effect.onError(() => releaseRetainedTake));
      const importedDelivery =
        nativeBootstrap === undefined && pendingImport !== null
          ? yield* prepareImportedConversation(
              session,
              workspace,
              protocolStart !== null,
              conversation?.owner ?? null,
            ).pipe(Effect.onError(() => releaseRetainedTake))
          : undefined;
      const startedArgv =
        nativeBootstrap === undefined ? homeArgv : nativeBootstrapArgv(homeArgv, nativeBootstrap);
      const resourceEnv = yield* resourceEnvOf(session, workspace, sender, true);
      if (!interactiveShell) {
        // A retained executor already has its mounts. Read its launch record, never provision
        // the project's current settings again; a joined session has no mount record of its own.
        yield* Effect.gen(function* () {
          const holder = yield* sessionExecutors.executorSessionOf(
            SealantWorkspaceId.make(workspace.id),
          );
          const mounted = holder ?? session;
          const repositorySessions =
            holder === null || holder.id === sessionId ? [sessionId] : [holder.id, sessionId];
          const repositories = (yield* Effect.forEach(repositorySessions, (id) =>
            sessionRepositories.listForSession(id),
          )).flat();
          yield* appendWorkspaceNote(
            workspace,
            project,
            worktree,
            mounted.referenceMounts,
            mounted.extraMounts,
            repositories,
            session.worktreeId,
            startAs === null
              ? null
              : { sessionId, user: startAs.user, env: inConversation?.env ?? startAs.env },
            startAs !== null &&
              imageHasScreen(
                (yield* sessionExecutors.executorSessionOf(SealantWorkspaceId.make(workspace.id)))
                  ?.workspaceImage ?? session.workspaceImage,
              ),
            session.purpose,
          );
        }).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.failCause(cause)
              : Effect.logWarning("session engine: the workspace note was not written").pipe(
                  Effect.annotateLogs({ sessionId, cause: Cause.pretty(cause) }),
                ),
          ),
        );
      }
      const records = launchRecords[plan.role];
      const processId = SessionProcessId.make(crypto.randomUUID());
      const workspaceId = SealantWorkspaceId.make(workspace.id);
      // The screen runs as the session's owner: a steerer's process cannot open its cookie.
      const onScreen =
        startAs === null || sender !== session.ownerUserId
          ? null
          : yield* displayOfLaunch(
              sessionId,
              workspaceId,
              (yield* sessionExecutors.executorSessionOf(workspaceId))?.workspaceImage ??
                session.workspaceImage,
              startAs.user,
            );
      const pty = yield* refuseIfStoppedDuringLaunch(sessionId).pipe(
        Effect.andThen(
          sealant.openSession(
            workspace.id,
            onScreen === null ? startedArgv : onScreenPath(startedArgv),
            launchOpenOptions({
              pipe: protocolStart !== null,
              person:
                startAs === null
                  ? null
                  : { user: startAs.user, env: inConversation?.env ?? startAs.env },
              resources: resourceEnv,
              env: {
                ...records.processEnv(processId),
                ...(startAs === null ? inConversation?.env : {}),
                ...(onScreen === null ? {} : screenEnvOf(onScreen.display, onScreen.user)),
              },
            }),
          ),
        ),
        Effect.onError(() => releaseRetainedTake),
        onFailureOrDefect((cause) =>
          settleUnlessHandedOver(`resume failed: ${failureWords(cause)}`).pipe(
            Effect.ignore({
              log: "Warn",
              message: "session engine: settle unless handed over failed; skipped",
            }),
          ),
        ),
      );
      const sealantRunId = SealantRunId.make(pty.runId);
      const claudeSessionFlag = startedArgv.indexOf("--session-id");
      const protocolProviderSessionId =
        protocolStart !== null && session.harness === "claude" && claudeSessionFlag >= 0
          ? (startedArgv.at(claudeSessionFlag + 1) ?? null)
          : null;
      // The PTY just opened in the retained workspace is this launch's until its process row
      // names it: any end before that — a refusal, a write that died, a shutdown — closes it.
      // The workspace stays with what holds it.
      const agentProcess = yield* untilRecorded(
        () =>
          closeProcessPty(SealantWorkspaceId.make(workspace.id), pty.id).pipe(
            Effect.ignore({
              log: "Debug",
              message: "session engine: close process pty failed; skipped",
            }),
          ),
        (unrecorded) =>
          Effect.gen(function* () {
            if (records.recordsRun) {
              const previousRun = yield* sessionRuns.latestForSession(sessionId);
              // Refused in words only over a run of the session still live.
              yield* createSessionRun({
                sessionId,
                harness: session.harness,
                sealantRunId,
                sealantWorkspaceId: SealantWorkspaceId.make(workspace.id),
                sealantSessionId: pty.id,
                ...(previousRun === null
                  ? {}
                  : {
                      environmentRevision: previousRun.environmentRevision,
                      environmentVariableNames: previousRun.environmentVariableNames,
                      secretRevision: previousRun.secretRevision,
                      secretNames: previousRun.secretNames,
                    }),
              });
            }
            yield* sessionLaunchRecords.setSealantIds(
              sessionId,
              records.recordsRun ? sealantRunId : null,
              SealantWorkspaceId.make(workspace.id),
            );
            yield* sessionLaunchRecords.setSealantSessionId(sessionId, pty.id);
            return yield* unrecorded.record(
              processes.create(
                records.process({
                  id: processId,
                  sessionId,
                  sealantWorkspaceId: SealantWorkspaceId.make(workspace.id),
                  sealantSessionId: pty.id,
                  sealantRunId,
                  launchCorrelationId,
                  kind: protocolStart === null ? "agent-pty" : "agent-protocol",
                  harness: interactiveShell ? "shell" : session.harness,
                  providerSessionId: interactiveShell
                    ? null
                    : (nativeImport?.providerSessionId ??
                      protocolProviderSessionId ??
                      providerSessionId ??
                      claudePin.providerSessionId),
                  protocolOptions:
                    protocolStart === null
                      ? null
                      : {
                          model: protocolStart.model ?? null,
                          effort: protocolStart.effort ?? null,
                          permissionMode: protocolStart.permissionMode ?? "bypass",
                        },
                  label: session.harness,
                  argv: shapedArgv,
                  // The person a process runs as is recorded on it (docs/adr/0016, decision 1).
                  runsAs: inConversation?.runsAs ?? (personStart === null ? null : sender),
                }),
              ),
            );
          }),
        // The take goes back with the start that failed, not 2 minutes later (review 2, P3-2).
      ).pipe(Effect.onError(() => releaseRetainedTake));
      // The session runs this way from here on (SLNT-1235): its agent has started.
      const startedMode = launchModeOf(plan);
      if (startedMode !== null) yield* sessionLaunchRecords.setMode(sessionId, startedMode);
      if (inConversation !== null && inConversation.fence !== null) {
        yield* bindConversationProcess(agentProcess, inConversation.fence).pipe(
          onFailureOrDefect((cause) =>
            endBrokenStart(
              agentProcess,
              pty.id,
              // Refused: another start took this conversation. A bind that died is a failed
              // resume.
              Option.isSome(Cause.findErrorOption(cause))
                ? {
                    how: "stopped",
                    exitCode: null,
                    outcome: "stopped",
                    summary: "another start took this conversation",
                  }
                : {
                    how: "exited",
                    exitCode: null,
                    outcome: "failed",
                    summary: `resume failed: ${failureWords(cause)}`,
                  },
              () => Effect.void,
            ).pipe(
              // A hand-over's own failure is its waiting turn's, never the session's (review of
              // mend#572, P3-5). An agent its close did not end still runs: its watcher settles
              // the session when it ends.
              Effect.flatMap((ended) =>
                ended
                  ? settleUnlessHandedOver(`resume failed: ${failureWords(cause)}`)
                  : Effect.void,
              ),
              Effect.ignore({
                log: "Warn",
                message: "session engine: end broken start failed; skipped",
              }),
            ),
          ),
        );
      }
      return {
        opencodeAtLaunch,
        personal,
        bootstrapWaited,
        inConversation,
        nativeBootstrap,
        importedDelivery,
        records,
        onScreen,
        pty,
        sealantRunId,
        agentProcess,
      } satisfies StartedRetainedAgent;
    });

    return RetainedAgentStarts.of({ start });
  });

  static readonly layerNoDeps: Layer.Layer<
    RetainedAgentStarts,
    never,
    | LaunchSupervision
    | SealantClient
    | SessionExecutorsRepo
    | SessionLaunchRecordsRepo
    | UserDotfilesRepo
    | SessionRunsRepo
    | SessionProcessesRepo
    | SessionHistoryRepo
    | SessionRepositoriesRepo
    | SharedConversationsRepo
    | SessionPrincipals
    | SessionWords
    | SessionGates
    | ExecutorIdentity
    | ExecutorLayouts
    | SessionRunWrites
    | CapturedHomes
    | AgentMemoryReads
    | WorkspaceFiles
    | ConversationCarries
    | ConversationStarts
    | NativeHistories
    | PersonalMcpDelivery
    | DotfilesBootstraps
    | LaunchSteps
    | ProcessExits
    | ProcessWatch
  > = Layer.effect(this, this.make);
}
