import {
  prepareNativeHistorySeed,
  type AgentStartOptions,
  nativeHistoryPaths,
  NativeHistoryError,
  rewriteNativeConversation,
} from "@mend/agent-protocol";
import {
  SessionsRepo,
  HarnessLayoutsRepo,
  ImportedConversationsRepo,
  SessionHistoryRepo,
  AgentConversationRepo,
  type ImportedConversation,
  type OrganizationSettingsRepo,
  type SessionChannelTokensRepo,
  type UserAgentLoginsRepo,
  type OrganizationsRepo,
  type UserGitAuthorRepo,
  type RemovalFencesRepo,
  type ProjectServiceRecipesRepo,
} from "@mend/db";
import {
  type SessionId,
  type CheckpointId,
  type AgentTurnId,
  type Sha,
  type SealantRunId,
  type SessionProcessId,
  type ContextSnapshotId,
} from "@mend/domain";
import {
  linuxHomeOf,
  type Session,
  sharesControl,
  isTextConversationFile,
  isConversationTranscript,
  type SessionProcess,
  type NativeHistorySeed,
  type TurnBoundaryId,
  type NativeSeedId,
  type NativeFileRef,
} from "@mend/domain/workbench";
import { type NetworkConfig } from "@mend/network";
import {
  SealantPlatformError,
  type PlacedLogin,
  SealantClient,
  PersonLayoutPlatform,
  type WorkspaceRef,
} from "@mend/sealant";
import { type DeploymentConfig } from "@mend/store";
import { Effect, Schema, Layer } from "effect";
import * as Context from "effect/Context";

import { type CaptureRuntime, type CaptureDrainPolicy } from "../../capture-runtime.ts";
import { claudePlanFileArgv } from "../../claude-plan-file.ts";
import { CLAUDE_AGENT_HOOKS } from "../../claude-settings.ts";
import {
  claudeSettingsOf,
  isConversationHarness,
  type ConversationHarness,
  conversationDirOf,
  conversationHomeOf,
  type ConversationReport,
} from "../../conversation-home.ts";
import { layoutRefused, type HarnessLayoutConfig } from "../../harness-layout-steps.ts";
import { processUserOf, savedDirOf } from "../../harness-layout.ts";
import { HARNESS_HOME_MOUNT_PATH } from "../../harness-state.ts";
import { historyBindingPaths } from "../../history-binding.ts";
import { nativeSeedProbeArgv, nativeHistoryReadArgv } from "../../native-fork-seed.ts";
import { personPlacesOf } from "../../person-deliveries.ts";
import { type ResourceRuntime } from "../../resources/runtime.ts";
import { type ResourceStatusReads } from "../../resources/status-reads.ts";
import { type PersonExec } from "../executors.ts";
import { ExecutorLayouts } from "../executors/layouts.ts";
import { ExecutorPickups } from "../executors/pickups.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { SessionPrincipals } from "../principals.ts";
import {
  type EngineRefusal,
  LaunchRefusedError,
  LaunchStepFailedError,
  SessionBusyError,
} from "../refusals.ts";
import { type SessionScopeRegistry } from "../session-scope-registry.ts";
import { SessionWords } from "../session-words.ts";
import { WorkspaceFiles } from "./workspace-files.ts";

const nativeBootstrapRefused = (message: string) =>
  new LaunchRefusedError({ reason: "native-fork", message: message });

/**
 * Permission prompts are the harness re-asking a question Mend already
 * answers: the session runs in an isolated workspace on its own
 * worktree, every byte is recorded, and nothing lands without review.
 * Default every harness to its bypass mode; a caller that passes the
 * flag itself (or a contrary one) is left alone.
 */
/**
 * A conversation a mode switch took ahead of its own start (review of mend#572, P2-3): provided
 * only to that switch's start, so no other start (a waiting turn's hand-over, a resume) can use it
 * (review 2 of mend#572, P3-1). Null everywhere else.
 */
export interface TakenAhead {
  readonly sessionId: SessionId;
  fence: number | null;
}

export const TakenAheadRef = Context.Reference<TakenAhead | null>("@mend/sessions/TakenAhead", {
  defaultValue: () => null,
});

/** Where a launch's conversation starts from: the session's conversation home, a native fork, an imported conversation, and taking a conversation over for a new process. */
export interface ConversationStartsShape {
  /**
   * The one live agent process of a conversation (decision 6), taken by every start path in a
   * person-layout executor: refused while a process the platform has not reported exited
   * holds it, an unreachable executor's included, so nobody starts a second.
   */
  readonly takeConversation: (
    sessionId: SessionId,
    launchId: string,
    replacedProcess: string | null,
  ) => Effect.Effect<number, SessionBusyError>;
  /**
   * Scheduled prompts in a person-layout executor (docs/adr/0016, decision 6): a durable cron
   * lives in the worktree and fires in whichever Claude process next holds its lock there, so
   * only the worktree's change owner's own Claude processes run with crons on (the
   * `personal` settings, the session-state switch only); anyone else's personal Claude
   * processes get the `no-cron` settings, which a repository's `env` cannot turn back on. The
   * settings go inline on the command line, so no file has to exist in the executor. A
   * launch that names its own `--settings` is left as it is. A terminal Claude, root's
   * included, also gets `CLAUDE_AGENT_HOOKS`.
   */
  readonly withClaudeSettings: (
    session: Session,
    argv: ReadonlyArray<string>,
    runsAs: string | null,
    terminal: boolean,
    login: PlacedLogin | undefined,
  ) => Effect.Effect<ReadonlyArray<string>>;
  /**
   * Whether a protocol agent of `session` runs in its conversation home in the executor of
   * `launchId` (docs/adr/0016, decision 6): a Claude or Codex conversation in a person-layout
   * executor that shared control is on for now, or that moved into `C` before (once shared
   * from the move on, until the session ends, also once control is turned off). Null
   * otherwise; with the flag off and nothing recorded, nothing is read.
   */
  readonly conversationOf: (
    session: Session,
    launchId: string | null,
    terminal?: boolean,
  ) => Effect.Effect<
    | { harness: ConversationHarness; owner: string; move: boolean; revisionKey: string }
    | { harness: ConversationHarness; owner: string; move: boolean; revisionKey?: never }
    | null
  >;
  /** The session's imported conversation (SLNT-895) while its first agent has not started over it. */
  readonly undeliveredImportOf: (session: Session) => Effect.Effect<ImportedConversation | null>;
  /**
   * The restart path of a once-shared conversation (decision 6): its next agent process, as
   * `sender`, in the conversation home, with the conversation moved into `C` the first time.
   * The sender's own user, home and logins come first (`startAsPerson`); then the hand-over:
   * the seed staged beside the old process's stop, its take, `H`'s login released, the
   * exchange, the sender's login written. What starts binds to the take's fence.
   */
  readonly startInConversation: (input: {
    readonly session: Session;
    readonly workspace: WorkspaceRef;
    readonly launchId: string;
    readonly conversation: {
      readonly harness: ConversationHarness;
      readonly owner: string;
      readonly move: boolean;
      readonly revisionKey?: string;
    };
    readonly sender: string;
    /** The sender's own person environment (`processAs`). */
    readonly personEnv: Readonly<Record<string, string>>;
    readonly providerSessionId: string | null;
    readonly model: string | null;
    readonly stop: Effect.Effect<void, SealantPlatformError | EngineRefusal> | null;
    /** The process `stop` ends, which the take is made from; null when none runs. */
    readonly replacing?: string | null;
    /** A hand-over's check at the stop (`HandOverCheck.stillQuiescent`). */
    readonly beforeStop?: Effect.Effect<boolean>;
  }) => Effect.Effect<
    {
      runsAs: string;
      env: Readonly<Record<string, string>>;
      resumePath: string | null;
      moved: boolean;
      staged: ConversationReport;
      fence: number | null;
      login: PlacedLogin | undefined;
    },
    SealantPlatformError | EngineRefusal
  >;
  /** Consume a retained seed only in the child's ordinary, isolated launch home. */
  readonly prepareNativeFork: (
    session: Session,
    workspace: WorkspaceRef,
    protocol: boolean,
    conversationOwner: string | null,
    resumePath: string | null,
  ) => Effect.Effect<
    | {
        kind: "seed";
        purpose: "rollback" | "fork";
        cutoff:
          | {
              readonly provider: "codex";
              readonly threadId: string;
              readonly throughTurnId: string;
              readonly historyMode: "legacy" | "paginated";
            }
          | {
              readonly provider: "claude";
              readonly sessionId: string;
              readonly throughMessageId: string;
            };
        sourcePath: string;
        childSessionId: string;
      }
    | { kind: "emptyOrigin"; purpose: "rollback"; childSessionId: string }
    | undefined,
    LaunchRefusedError | SealantPlatformError | LaunchStepFailedError
  >;
  /**
   * A person's imported conversation (SLNT-895), written into this launch's harness home before
   * its first agent starts, rewritten with every path for `/workspace/repo` and this home: the
   * session's conversation home (`C`, seen as `H`) in the person layout, else the shared
   * home. The agent then resumes the conversation by its own id. Undefined when the session
   * holds none, or its first agent already started over it; a later launch resumes through
   * the ordinary saved state.
   */
  readonly prepareImportedConversation: (
    session: Session,
    workspace: WorkspaceRef,
    protocol: boolean,
    conversationOwner: string | null,
  ) => Effect.Effect<
    { providerSessionId: string; resumePath: string | null } | undefined,
    LaunchRefusedError
  >;
  /** The same native plan scope on launch, resume and surviving-pipe reattachment. */
  readonly claudePlanFileFor: (
    process: SessionProcess,
  ) => Effect.Effect<
    ((filePath: string, blockedPath: string) => Effect.Effect<boolean>) | undefined
  >;
  /** Claude initialize can acknowledge a prefix before writing the replacement transcript. */
  readonly unusedHistoryReplacement: (session: Session) => Effect.Effect<
    {
      binding: {
        readonly provider: "claude" | "codex";
        readonly providerSessionId: string;
        readonly ownerId: string;
        readonly key: string;
        readonly location: "holderHome" | "revisionHome";
        readonly verifiedDigest: string;
      };
      boundary: {
        readonly observedAt: Date;
        readonly sessionId: SessionId;
        readonly id: TurnBoundaryId;
        readonly checkpointId: CheckpointId;
        readonly selection: {
          readonly model: string | null;
          readonly effort: "low" | "medium" | "high" | "xhigh" | "max" | "ultra" | null;
          readonly harness: "claude" | "codex" | "antigravity";
          readonly interactionMode: "default" | "plan";
          readonly speed?: "standard" | "fast";
          readonly permissionMode?: "bypass" | "ask";
        };
        readonly anchor:
          | { readonly kind: "turn"; readonly turnId: AgentTurnId }
          | { readonly kind: "threadStart" }
          | { readonly kind: "forkBase"; readonly sourceBoundaryId: TurnBoundaryId };
        readonly nativeSeedId: NativeSeedId | null;
        readonly reviewBase: { readonly sha: Sha; readonly ref: string };
        readonly repositorySeed: {
          readonly packs: readonly string[];
          readonly objectFormat: "sha256" | "sha1";
          readonly worktreeTree: Sha;
          readonly indexTree: Sha;
        } | null;
        readonly record: { readonly runId: SealantRunId; readonly seq: bigint };
        readonly revision: number;
        readonly checkpointSha: Sha;
        readonly gitHead: Sha;
        readonly nativeObservedAt: Date;
        readonly originProof?: {
          readonly processId: SessionProcessId;
          readonly beforeFirstDispatch: true;
          readonly contextSnapshotId: ContextSnapshotId | null;
        };
      };
    } | null,
    LaunchRefusedError
  >;
  readonly boundNativePaths: (
    workspace: WorkspaceRef,
    root: string,
    provider: ConversationHarness,
    providerSessionId: string,
    allowUnwritten?: boolean,
  ) => Effect.Effect<
    {
      readonly nativePaths: ReadonlyArray<string>;
      readonly nativeRefs: ReadonlyArray<NativeFileRef>;
    },
    LaunchRefusedError
  >;
  readonly deliverNativeBootstrap: (
    seed: {
      readonly manifest: NativeHistorySeed;
      readonly files: ReadonlyArray<{ readonly relativePath: string; readonly content: string }>;
    },
    session: Session,
    workspace: WorkspaceRef,
    root: string,
    nativeHome: string,
    childSessionId: string,
    purpose: "rollback" | "fork",
    as?: PersonExec,
  ) => Effect.Effect<
    {
      kind: "seed";
      purpose: "rollback" | "fork";
      cutoff:
        | {
            readonly provider: "codex";
            readonly threadId: string;
            readonly throughTurnId: string;
            readonly historyMode: "legacy" | "paginated";
          }
        | {
            readonly provider: "claude";
            readonly sessionId: string;
            readonly throughMessageId: string;
          };
      sourcePath: string;
      childSessionId: string;
    },
    LaunchRefusedError | SealantPlatformError
  >;
}

/** Where a launch's conversation starts from: the session's conversation home, a native fork, an imported conversation, and taking a conversation over for a new process. */
export class ConversationStarts extends Context.Service<
  ConversationStarts,
  ConversationStartsShape
>()("@mend/sessions/engine/provisioning/ConversationStarts") {
  static readonly make: Effect.Effect<
    ConversationStartsShape,
    never,
    | WorkspaceFiles
    | SealantClient
    | AgentConversationRepo
    | SessionsRepo
    | SessionHistoryRepo
    | ImportedConversationsRepo
    | HarnessLayoutsRepo
    | PersonLayoutPlatform
    | SessionPrincipals
    | SessionWords
    | ExecutorLayouts
    | ExecutorPickups
  > = Effect.gen(function* () {
    const { writeWorkspaceFiles } = yield* WorkspaceFiles;
    const sealant = yield* SealantClient;
    const conversations = yield* AgentConversationRepo;
    const sessions = yield* SessionsRepo;
    const history = yield* SessionHistoryRepo;
    const importedConversations = yield* ImportedConversationsRepo;

    // Per-person harness homes (docs/adr/0016), `MEND_HARNESS_LAYOUT=person` unless the operator
    // opts out: with `MEND_HARNESS_LAYOUT=shared` and no worktree recorded `person`, a launch
    // reads one row here and runs as before.
    const harnessLayouts = yield* HarnessLayoutsRepo;
    const personPlatform = yield* PersonLayoutPlatform;
    const { capture } = yield* SessionPrincipals;
    const { noteLaunchWords } = yield* SessionWords;
    const { layoutSteps, executorLayoutOf, requireSharedLoginHolder, conversationSteps } =
      yield* ExecutorLayouts;
    const { execAsPerson } = yield* ExecutorPickups;

    /**
     * Scheduled prompts in a person-layout executor (docs/adr/0016, decision 6): a durable cron
     * lives in the worktree and fires in whichever Claude process next holds its lock there, so
     * only the worktree's change owner's own Claude processes run with crons on (the
     * `personal` settings, the session-state switch only); anyone else's personal Claude
     * processes get the `no-cron` settings, which a repository's `env` cannot turn back on. The
     * settings go inline on the command line, so no file has to exist in the executor. A
     * launch that names its own `--settings` is left as it is. A terminal Claude, root's
     * included, also gets `CLAUDE_AGENT_HOOKS`.
     */
    const withClaudeSettings = (
      session: Session,
      argv: ReadonlyArray<string>,
      runsAs: string | null,
      terminal: boolean,
      /** What the Claude login in `runsAs`'s home spends (`processAs`). */
      login: PlacedLogin | undefined,
    ): Effect.Effect<ReadonlyArray<string>> =>
      Effect.gen(function* () {
        if (argv[0] !== "claude" || argv.includes("--settings")) return argv;
        if (runsAs === null && !terminal) return argv;
        const hooks = terminal ? { hooks: CLAUDE_AGENT_HOOKS } : {};
        if (runsAs === null) return [...argv, "--settings", JSON.stringify(hooks)];
        const first = (yield* sessions.listForWorktree(session.worktreeId))
          .filter((member) => member.ownerUserId !== null)
          .toSorted((a, b) => a.createdAt.getTime() - b.createdAt.getTime())[0];
        const changeOwner = first?.ownerUserId ?? session.ownerUserId;
        const settings = claudeSettingsOf(changeOwner === runsAs ? "personal" : "no-cron", login);
        return [...argv, "--settings", JSON.stringify({ ...settings, ...hooks })];
      });

    /** The session's imported conversation (SLNT-895) while its first agent has not started over it. */
    const undeliveredImportOf = (session: Session) =>
      importedConversations
        .bySession(session.id)
        .pipe(
          Effect.map((imported) =>
            imported === null ||
            imported.deliveredAt !== null ||
            imported.harness !== session.harness
              ? null
              : imported,
          ),
        );

    /**
     * Whether a protocol agent of `session` runs in its conversation home in the executor of
     * `launchId` (docs/adr/0016, decision 6): a Claude or Codex conversation in a person-layout
     * executor that shared control is on for now, or that moved into `C` before (once shared
     * from the move on, until the session ends, also once control is turned off). Null
     * otherwise; with the flag off and nothing recorded, nothing is read.
     */
    const conversationOf = Effect.fnUntraced(function* (
      session: Session,
      launchId: string | null,
      /**
       * A terminal start (a takeover, `mend attach`): it continues a conversation already in
       * `C`, and never moves one there (a terminal session moves nothing, decision 6).
       */
      terminal = false,
    ) {
      const harness = session.harness;
      if (!isConversationHarness(harness)) return null;
      const binding = yield* history.nativeBinding?.(session.id) ?? Effect.succeed(null);
      if (binding?.location === "holderHome") return null;
      if (binding !== null)
        return { harness, owner: binding.ownerId, move: false, revisionKey: binding.key };
      if (capture === null || session.ownerUserId === null || !layoutSteps.personPossible())
        return null;
      if ((yield* layoutSteps.layoutOfLaunch(launchId)) !== "person") return null;
      const record = yield* harnessLayouts.sharedConversationOf(session.id);
      const fork = yield* history.fork(session.id);
      // An imported conversation is delivered into `C` at its first launch, as a fork's is.
      const imported = yield* undeliveredImportOf(session);
      if (
        record === null &&
        (terminal || !sharesControl(session)) &&
        fork === null &&
        imported === null
      )
        return null;
      return {
        harness,
        owner: record?.owner ?? session.ownerUserId,
        move: record === null,
      } satisfies {
        readonly harness: ConversationHarness;
        readonly owner: string;
        readonly move: boolean;
      };
    });

    const deliverNativeBootstrap = Effect.fn("SessionEngine.deliverNativeBootstrap")(function* (
      seed: {
        readonly manifest: NativeHistorySeed;
        readonly files: ReadonlyArray<{
          readonly relativePath: string;
          readonly content: string;
        }>;
      },
      session: Session,
      workspace: WorkspaceRef,
      root: string,
      nativeHome: string,
      childSessionId: string,
      purpose: "fork" | "rollback",
      as?: PersonExec,
    ) {
      const holder = root !== nativeHome && nativeHome === HARNESS_HOME_MOUNT_PATH;
      const prepared = yield* prepareNativeHistorySeed({
        ...seed,
        home: nativeHome,
        childSessionId,
        isolateNativeState: holder,
      }).pipe(Effect.mapError((error) => nativeBootstrapRefused(error.message)));
      const deliver = (target: string, files: typeof prepared.files, refs: typeof prepared.refs) =>
        Effect.gen(function* () {
          const probe = () =>
            Effect.gen(function* () {
              const argv = nativeSeedProbeArgv(target, refs);
              const result = yield* as === undefined
                ? sealant.exec(workspace.id, argv)
                : execAsPerson(workspace, as, argv);
              if (result.exitCode !== 0)
                return yield* nativeBootstrapRefused(
                  "The retained native seed contains a link or modified file. Recovery is required before sending.",
                );
              return yield* Schema.decodeUnknownEffect(
                Schema.fromJsonString(Schema.Array(Schema.String)),
              )(result.stdout).pipe(
                Effect.mapError(() =>
                  nativeBootstrapRefused("The retained native seed could not be verified."),
                ),
              );
            });
          const missing = new Set(yield* probe());
          yield* writeWorkspaceFiles(
            session,
            workspace,
            files
              .filter((file) => missing.has(file.relativePath))
              .map((file) => ({
                path: `${target}/${file.relativePath}`,
                bytes: new TextEncoder().encode(file.content),
                within: { root: target, directoryMode: 0o700, fileMode: 0o600 },
              })),
            "workspace-files",
            as,
          ).pipe(
            Effect.mapError(() =>
              nativeBootstrapRefused(
                "The retained native history could not be delivered to the child.",
              ),
            ),
          );
          if ((yield* probe()).length !== 0)
            return yield* nativeBootstrapRefused("The retained native seed is incomplete.");
        });
      yield* deliver(root, prepared.files, prepared.refs);
      if (holder) {
        const auxiliary = prepared.files.filter(
          (file) => file.relativePath !== prepared.selectedFile.relativePath,
        );
        const refs = prepared.refs.filter(
          (file) => file.relativePath !== prepared.selectedFile.relativePath,
        );
        if (prepared.cutoff.provider === "codex")
          yield* deliver(nativeHome, prepared.files, prepared.refs);
        else yield* deliver(nativeHome, auxiliary, refs);
      }
      return {
        kind: "seed",
        purpose,
        cutoff: prepared.cutoff,
        sourcePath: `${holder && prepared.cutoff.provider === "codex" ? nativeHome : root}/${prepared.selectedFile.relativePath}`,
        childSessionId,
      } satisfies NonNullable<AgentStartOptions["nativeBootstrap"]>;
    });

    const boundNativePaths = (
      workspace: WorkspaceRef,
      root: string,
      provider: ConversationHarness,
      providerSessionId: string,
      allowUnwritten = false,
    ) =>
      Effect.gen(function* () {
        const execute = (relative?: string) =>
          sealant.exec(workspace.id, nativeHistoryReadArgv(root, relative)).pipe(
            Effect.mapError((error) => nativeBootstrapRefused(error.message)),
            Effect.flatMap((result) =>
              result.exitCode === 0
                ? Effect.succeed(result.stdout)
                : Effect.fail(
                    nativeBootstrapRefused(
                      "The bound native history could not be read without following links.",
                    ),
                  ),
            ),
          );
        const paths = yield* execute().pipe(
          Effect.flatMap(
            Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(Schema.String))),
          ),
          Effect.mapError(() =>
            nativeBootstrapRefused("The bound native history could not be listed."),
          ),
        );
        return yield* nativeHistoryPaths({
          provider,
          sessionId: providerSessionId,
          paths,
          allowUnwritten,
          read: (relative) =>
            execute(relative).pipe(
              Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.String))),
              Effect.mapError(
                () =>
                  new NativeHistoryError({
                    message: "The selected native file could not be read.",
                  }),
              ),
            ),
        }).pipe(Effect.mapError((error) => nativeBootstrapRefused(error.message)));
      });

    /** Claude initialize can acknowledge a prefix before writing the replacement transcript. */
    const unusedHistoryReplacement = (session: Session) =>
      Effect.gen(function* () {
        if (session.harness !== "claude") return null;
        const binding = yield* history.nativeBinding?.(session.id) ?? Effect.succeed(null);
        if (binding === null) return null;
        const position = yield* history.historyPosition(session.id);
        const turns = yield* conversations.listTurns(session.id);
        if (
          turns.some(
            (turn) =>
              turn.bornHistoryRevision === position?.historyRevision &&
              (turn.startedAt !== null || turn.providerTurnId !== null),
          )
        )
          return null;
        const view = yield* history.read(session.id);
        const operation = view.rollback;
        if (
          operation === undefined ||
          operation === null ||
          operation.progress.kind !== "complete" ||
          operation.intent.toRevision !== position?.historyRevision
        )
          return yield* nativeBootstrapRefused(
            "The replacement's exact source receipt is unavailable.",
          );
        const boundary = yield* history.boundary(operation.intent.targetBoundaryId);
        if (boundary === null)
          return yield* nativeBootstrapRefused(
            "The replacement's exact native source is unavailable.",
          );
        return { binding, boundary };
      });

    /** Consume a retained seed only in the child's ordinary, isolated launch home. */
    const prepareNativeFork = Effect.fn("SessionEngine.prepareNativeFork")(function* (
      session: Session,
      workspace: WorkspaceRef,
      protocol: boolean,
      conversationOwner: string | null,
      resumePath: string | null,
    ) {
      const activeBinding = yield* history.nativeBinding?.(session.id) ?? Effect.succeed(null);
      if (activeBinding !== null) {
        const unused = yield* unusedHistoryReplacement(session);
        if (unused === null || resumePath !== null) {
          if (activeBinding.location === "holderHome")
            yield* boundNativePaths(
              workspace,
              historyBindingPaths(activeBinding, session.id).saved,
              activeBinding.provider,
              activeBinding.providerSessionId,
            ).pipe(
              Effect.mapError(
                (error) =>
                  new LaunchStepFailedError({
                    reason: "conversation-not-placed",
                    message: error.message,
                  }),
              ),
            );
          return undefined;
        }
        if (!protocol)
          return yield* nativeBootstrapRefused(
            "Send a conversation message to materialize this retained prefix before switching modes.",
          );
        const { boundary, binding } = unused;
        if (boundary.nativeSeedId === null) {
          if (
            boundary.anchor.kind !== "threadStart" ||
            boundary.originProof?.beforeFirstDispatch !== true
          )
            return yield* nativeBootstrapRefused("This replacement has no proved empty origin.");
          return {
            kind: "emptyOrigin",
            purpose: "rollback",
            childSessionId: binding.providerSessionId,
          } satisfies NonNullable<AgentStartOptions["nativeBootstrap"]>;
        }
        const seed = yield* history.seed(boundary.nativeSeedId);
        if (seed === null)
          return yield* nativeBootstrapRefused(
            "This replacement's exact native prefix is unavailable.",
          );
        const person = yield* harnessLayouts
          .ensureIdentity(binding.ownerId)
          .pipe(Effect.mapError((error) => nativeBootstrapRefused(error.message)));
        const as: PersonExec | undefined =
          capture === null ||
          (yield* executorLayoutOf(session, session.sealantWorkspaceId)) !== "person"
            ? undefined
            : {
                person,
                user: processUserOf(person),
                sessionId: session.id,
                places: personPlacesOf(HARNESS_HOME_MOUNT_PATH, person),
              };
        return yield* deliverNativeBootstrap(
          seed,
          session,
          workspace,
          historyBindingPaths(binding, session.id).seed,
          historyBindingPaths(binding, session.id).home,
          binding.providerSessionId,
          "rollback",
          as,
        );
      }
      const retained = yield* history.fork(session.id);
      if (retained === null) return undefined;
      if (!protocol)
        return yield* nativeBootstrapRefused(
          "Prepare this fork with a conversation message before switching to terminal mode.",
        );
      if (session.ownerUserId === null)
        return yield* nativeBootstrapRefused("This fork has no owner login.");
      if (!isConversationHarness(session.harness))
        return yield* nativeBootstrapRefused("This fork has an unsupported native provider.");
      const login = yield* personPlatform.loginOf(session.ownerUserId, session.harness);
      if (login._tag !== "active")
        return yield* nativeBootstrapRefused(
          "Connect and select your own provider login before sending to this fork.",
        );
      const progress = retained.operation.progress;
      if (progress.kind !== "awaitingNative" && progress.kind !== "complete")
        return yield* nativeBootstrapRefused(
          "The fork's files are not prepared. Retry its original fork command.",
        );
      if (capture !== null && conversationOwner === null)
        return yield* nativeBootstrapRefused(
          "This fork requires an isolated person conversation home.",
        );
      if (progress.kind === "complete") {
        // A durable binding is not evidence of a saved native file. In particular Claude's
        // initialize acknowledges the cutoff before it creates a transcript. Never turn a
        // missing, already-used child into a new conversation.
        if (resumePath !== null || capture === null) return undefined;
        const turns = yield* conversations.listTurns(session.id);
        if (session.harness !== "claude" || turns.length > 0)
          return yield* nativeBootstrapRefused(
            "The bound native child history is unavailable. Recovery is required before another message can run.",
          );
      }
      const seed = yield* history.seed(retained.provenance.sourceNativeSeedId);
      if (seed === null || seed.manifest.cutoff.provider !== session.harness)
        return yield* nativeBootstrapRefused("The fork's retained native history is unavailable.");
      const root =
        conversationOwner === null
          ? HARNESS_HOME_MOUNT_PATH
          : conversationDirOf(HARNESS_HOME_MOUNT_PATH, conversationOwner, session.id);
      const person =
        conversationOwner === null
          ? null
          : yield* harnessLayouts
              .ensureIdentity(session.ownerUserId)
              .pipe(Effect.mapError((error) => nativeBootstrapRefused(error.message)));
      const as: PersonExec | undefined =
        person === null
          ? undefined
          : {
              person,
              user: processUserOf(person),
              sessionId: session.id,
              places: personPlacesOf(HARNESS_HOME_MOUNT_PATH, person),
            };
      return yield* deliverNativeBootstrap(
        seed,
        session,
        workspace,
        root,
        conversationOwner === null ? HARNESS_HOME_MOUNT_PATH : conversationHomeOf(session.id),
        session.id,
        "fork",
        as,
      );
    });

    /**
     * A person's imported conversation (SLNT-895), written into this launch's harness home before
     * its first agent starts, rewritten with every path for `/workspace/repo` and this home: the
     * session's conversation home (`C`, seen as `H`) in the person layout, else the shared
     * home. The agent then resumes the conversation by its own id. Undefined when the session
     * holds none, or its first agent already started over it; a later launch resumes through
     * the ordinary saved state.
     */
    const prepareImportedConversation = Effect.fnUntraced(function* (
      session: Session,
      workspace: WorkspaceRef,
      protocol: boolean,
      conversationOwner: string | null,
    ) {
      const imported = yield* undeliveredImportOf(session);
      if (imported === null) return undefined;
      if (!protocol)
        return yield* nativeBootstrapRefused(
          "Send a message to this imported conversation before opening it in a terminal.",
        );
      const root =
        conversationOwner === null
          ? HARNESS_HOME_MOUNT_PATH
          : conversationDirOf(HARNESS_HOME_MOUNT_PATH, conversationOwner, session.id);
      const home =
        conversationOwner === null ? HARNESS_HOME_MOUNT_PATH : conversationHomeOf(session.id);
      const person =
        conversationOwner === null
          ? null
          : yield* harnessLayouts
              .ensureIdentity(conversationOwner)
              .pipe(Effect.mapError((error) => nativeBootstrapRefused(error.message)));
      const as: PersonExec | undefined =
        person === null
          ? undefined
          : {
              person,
              user: processUserOf(person),
              sessionId: session.id,
              places: personPlacesOf(HARNESS_HOME_MOUNT_PATH, person),
            };
      const stored = yield* importedConversations.files(session.id);
      const utf8 = new TextDecoder("utf-8", { fatal: true });
      // Text the rewrite reads as UTF-8 (checked on the way in); a screenshot as its bytes.
      const asText = (file: (typeof stored)[number]) =>
        isTextConversationFile(file.relativePath)
          ? utf8.decode(file.bytes)
          : Buffer.from(file.bytes).toString("latin1");
      const rewritten = yield* Effect.try({
        try: () =>
          stored.map((file) => ({ relativePath: file.relativePath, content: asText(file) })),
        catch: () => nativeBootstrapRefused("The imported conversation is no longer readable."),
      }).pipe(
        Effect.flatMap((files) =>
          rewriteNativeConversation({
            provider: imported.harness,
            files,
            source: imported.source,
            target: { checkout: "/workspace/repo", home },
          }).pipe(
            Effect.mapError((error) =>
              nativeBootstrapRefused(
                `The imported conversation could not be prepared for this workspace: ${error.message}`,
              ),
            ),
          ),
        ),
      );
      yield* writeWorkspaceFiles(
        session,
        workspace,
        rewritten.files.map((file) => ({
          path: `${root}/${file.relativePath}`,
          bytes: isTextConversationFile(file.relativePath)
            ? new TextEncoder().encode(file.content)
            : new Uint8Array(Buffer.from(file.content, "latin1")),
          within: { root, directoryMode: 0o700, fileMode: 0o600 },
        })),
        "workspace-files",
        as,
      ).pipe(
        Effect.mapError(() =>
          nativeBootstrapRefused(
            "The imported conversation could not be written into this workspace.",
          ),
        ),
      );
      // Counts only: the conversation's paths are the person's, and never logged.
      yield* Effect.logInfo("session engine: imported conversation delivered").pipe(
        Effect.annotateLogs({
          sessionId: session.id,
          files: rewritten.files.length,
          rewritten: rewritten.report.rewritten,
          leftovers: rewritten.report.leftovers.length,
        }),
      );
      const transcript = rewritten.files.find((file) =>
        isConversationTranscript(imported.harness, imported.nativeId, file.relativePath),
      );
      return {
        providerSessionId: imported.nativeId,
        resumePath: transcript === undefined ? null : `${home}/${transcript.relativePath}`,
      };
    });

    /** The same native plan scope on launch, resume and surviving-pipe reattachment. */
    const claudePlanFileFor = Effect.fnUntraced(function* (process: SessionProcess) {
      if (process.harness !== "claude" || process.providerSessionId === null) return undefined;
      const binding = yield* history.nativeBinding?.(process.sessionId) ?? Effect.succeed(null);
      const holder = binding?.location === "holderHome";
      const person =
        holder || process.runsAs === null
          ? null
          : ((yield* harnessLayouts.identitiesOf([process.runsAs]))[0] ?? null);
      if (!holder && process.runsAs !== null && person === null) return undefined;
      const conversation =
        person === null ? null : yield* harnessLayouts.sharedConversationOf(process.sessionId);
      const savedHome =
        binding !== null
          ? historyBindingPaths(binding, process.sessionId).saved
          : conversation !== null
            ? conversationDirOf(HARNESS_HOME_MOUNT_PATH, conversation.owner, process.sessionId)
            : person === null
              ? HARNESS_HOME_MOUNT_PATH
              : savedDirOf(HARNESS_HOME_MOUNT_PATH, person.accountId);
      const planScope = {
        savedClaudeDirectory: `${savedHome}/.claude`,
        providerSessionId: process.providerSessionId,
        cwd: "/workspace/repo",
        configDirectory:
          conversation !== null
            ? `${conversationHomeOf(process.sessionId)}/.claude`
            : person === null
              ? undefined
              : `${linuxHomeOf(person)}/.claude`,
      };
      return (filePath: string, blockedPath: string): Effect.Effect<boolean> =>
        Effect.gen(function* () {
          const result = yield* sealant.exec(
            process.sealantWorkspaceId,
            claudePlanFileArgv(planScope, filePath, blockedPath),
            person === null ? undefined : { user: processUserOf(person) },
          );
          return result.exitCode === 0 && result.stdout.trim() === "true";
        }).pipe(
          Effect.catch(() => Effect.succeed(false)),
          Effect.timeoutOrElse({ duration: "5 seconds", orElse: () => Effect.succeed(false) }),
        );
    });

    /**
     * The one live agent process of a conversation (decision 6), taken by every start path in a
     * person-layout executor: refused while a process the platform has not reported exited
     * holds it, an unreachable executor's included, so nobody starts a second.
     */
    const takeConversation = Effect.fnUntraced(function* (
      sessionId: SessionId,
      launchId: string,
      /** The process this start replaces, taken from while it still runs (a hand-over's). */
      replacedProcess: string | null,
    ) {
      const take = yield* harnessLayouts.takeConversation(sessionId, launchId, replacedProcess);
      if (take.taken) return take.fence;
      return yield* new SessionBusyError({
        reason: "conversation-held",
        message:
          take.processId === null
            ? "Another start of this conversation is under way, so a second one was not started."
            : "This conversation's agent is still running, and Mend has not seen it end, so a second one was not started.",
      });
    });

    /**
     * The restart path of a once-shared conversation (decision 6): its next agent process, as
     * `sender`, in the conversation home, with the conversation moved into `C` the first time.
     * The sender's own user, home and logins come first (`startAsPerson`); then the hand-over:
     * the seed staged beside the old process's stop, its take, `H`'s login released, the
     * exchange, the sender's login written. What starts binds to the take's fence.
     */

    const startInConversation = Effect.fn("SessionEngine.startInConversation")(function* (input: {
      readonly session: Session;
      readonly workspace: WorkspaceRef;
      readonly launchId: string;
      readonly conversation: {
        readonly harness: ConversationHarness;
        readonly owner: string;
        readonly move: boolean;
        readonly revisionKey?: string;
      };
      readonly sender: string;
      /** The sender's own person environment (`processAs`). */
      readonly personEnv: Readonly<Record<string, string>>;
      readonly providerSessionId: string | null;
      readonly model: string | null;
      readonly stop: Effect.Effect<void, SealantPlatformError | EngineRefusal> | null;
      /** The process `stop` ends, which the take is made from; null when none runs. */
      readonly replacing?: string | null;
      /** A hand-over's check at the stop (`HandOverCheck.stillQuiescent`). */
      readonly beforeStop?: Effect.Effect<boolean>;
    }) {
      const sharedRoot =
        capture === null || (yield* layoutSteps.layoutOfLaunch(input.launchId)) !== "person";
      if (sharedRoot)
        yield* requireSharedLoginHolder(input.session, input.sender).pipe(
          Effect.mapError((error) => layoutRefused(error.message)),
        );
      const ahead = yield* TakenAheadRef;
      const unusedReplacement = yield* unusedHistoryReplacement(input.session).pipe(
        Effect.mapError((error) => layoutRefused(error.message)),
      );
      const identities = yield* Effect.all([
        harnessLayouts.ensureIdentity(input.conversation.owner),
        harnessLayouts.ensureIdentity(input.sender),
      ]).pipe(Effect.mapError((error) => layoutRefused(error.message)));
      const [owner, sender] = identities;
      const handed = yield* conversationSteps.handOver({
        workspace: input.workspace,
        sessionId: input.session.id,
        harness: input.conversation.harness,
        ...(input.conversation.revisionKey === undefined
          ? {}
          : { revisionKey: input.conversation.revisionKey }),
        owner,
        sender,
        providerSessionId: unusedReplacement === null ? input.providerSessionId : null,
        model: input.model,
        move: input.conversation.move,
        stop: input.stop,
        personEnv: input.personEnv,
        sharedRoot,
        take: Effect.suspend(() => {
          if (ahead !== null && ahead.sessionId === input.session.id && ahead.fence !== null) {
            const fence = ahead.fence;
            ahead.fence = null;
            return Effect.succeed(fence);
          }
          return takeConversation(input.session.id, input.launchId, input.replacing ?? null);
        }),
        untake: (fence) => harnessLayouts.releaseConversation(input.session.id, { fence }),
        ...(input.beforeStop === undefined ? {} : { beforeStop: input.beforeStop }),
        ...(input.replacing === undefined || input.replacing === null
          ? {}
          : {
              keep: (fence: number) =>
                harnessLayouts
                  .bindConversation(input.session.id, fence, input.replacing ?? "")
                  .pipe(Effect.asVoid),
            }),
      });
      if (handed.moved) {
        yield* harnessLayouts.markConversationShared(input.session.id, owner.accountId);
      }
      // What the previous agent left running in its home after it exited was ended: said, never
      // silent (review of mend#572, P3-6).
      if (handed.staged.ended > 0) {
        yield* noteLaunchWords(
          input.session.id,
          `ended ${handed.staged.ended} process${handed.staged.ended === 1 ? "" : "es"} the previous agent left running`,
        ).pipe(
          Effect.ignore({
            log: "Warn",
            message: "session engine: note launch words failed; skipped",
          }),
        );
      }
      return { ...handed, runsAs: sender.accountId };
    });

    return ConversationStarts.of({
      takeConversation,
      withClaudeSettings,
      conversationOf,
      undeliveredImportOf,
      startInConversation,
      prepareNativeFork,
      prepareImportedConversation,
      claudePlanFileFor,
      unusedHistoryReplacement,
      boundNativePaths,
      deliverNativeBootstrap,
    });
  });
  static readonly layerNoDeps: Layer.Layer<
    ConversationStarts,
    never,
    | WorkspaceFiles
    | SealantClient
    | AgentConversationRepo
    | SessionsRepo
    | SessionHistoryRepo
    | ImportedConversationsRepo
    | HarnessLayoutsRepo
    | PersonLayoutPlatform
    | SessionPrincipals
    | SessionWords
    | ExecutorLayouts
    | ExecutorPickups
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    ConversationStarts,
    never,
    | SealantClient
    | SessionsRepo
    | SessionScopeRegistry
    | DeploymentConfig
    | OrganizationSettingsRepo
    | CaptureRuntime
    | NetworkConfig
    | SessionChannelTokensRepo
    | UserGitAuthorRepo
    | ResourceStatusReads
    | RemovalFencesRepo
    | ProjectServiceRecipesRepo
    | OrganizationsRepo
    | CaptureDrainPolicy
    | ResourceRuntime
    | UserAgentLoginsRepo
    | SessionHistoryRepo
    | PersonLayoutPlatform
    | HarnessLayoutConfig
    | HarnessLayoutsRepo
    | AgentConversationRepo
    | ImportedConversationsRepo
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(
      Layer.provide(
        Layer.mergeAll(
          SessionPrincipals.layer,
          ExecutorLayouts.layer,
          ExecutorPickups.layer,
          WorkspaceFiles.layer,
          SessionWords.layer,
        ),
      ),
    ),
  );
}
