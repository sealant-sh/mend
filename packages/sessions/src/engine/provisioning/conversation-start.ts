import { rewriteNativeConversation } from "@mend/agent-protocol";
import type { WorktreesRepo } from "@mend/db";
import {
  SessionListsRepo,
  SharedConversationsRepo,
  LinuxIdentitiesRepo,
  ImportedConversationsRepo,
  SessionHistoryRepo,
  type ConversationTurnsRepo,
  type ImportedConversation,
  type OrganizationSettingsRepo,
  type SessionChannelTokensRepo,
  type UserAgentLoginsRepo,
  type UserGitAuthorRepo,
  type RemovalFencesRepo,
  type ProjectServiceRecipesRepo,
  type OrganizationMembersRepo,
  type ExecutorRetirementsRepo,
  type HarnessLayoutsRepo,
  type SessionRollbacksRepo,
  type SessionLifecycleRepo,
  type SessionsRepo,
  type SessionExecutorsRepo,
  type SessionCaptureDrainsRepo,
  type SessionExecutorEvidenceRepo,
  type SessionLaunchRecordsRepo,
} from "@mend/db";
import { type SessionId } from "@mend/domain";
import {
  linuxHomeOf,
  type Session,
  sharesControl,
  isTextConversationFile,
  isConversationTranscript,
  type SessionProcess,
} from "@mend/domain/workbench";
import { type NetworkConfig } from "@mend/network";
import {
  SealantPlatformError,
  type PlacedLogin,
  PersonLayoutPlatform,
  type WorkspaceRef,
  type SealantPlatformServices,
  SealantProcesses,
} from "@mend/sealant";
import { type DeploymentConfig } from "@mend/store";
import { Effect, Layer } from "effect";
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
import { personPlacesOf } from "../../person-deliveries.ts";
import { type ResourceRuntime } from "../../resources/runtime.ts";
import { type ResourceStatusReads } from "../../resources/status-reads.ts";
import { type PersonExec } from "../executors.ts";
import { ExecutorLayouts } from "../executors/layouts.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { SessionPrincipals } from "../principals.ts";
import { type EngineRefusal, LaunchRefusedError, SessionBusyError } from "../refusals.ts";
import { type SessionScopeRegistry } from "../session-scope-registry.ts";
import { SessionWords } from "../session-words.ts";
import { NativeHistories } from "./native-histories.ts";
import { nativeBootstrapRefused } from "./native-histories.ts";
import { WorkspaceFiles } from "./workspace-files.ts";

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

export const TakenAheadRef = Context.Reference<TakenAhead | null>(
  "@mend/sessions/engine/provisioning/TakenAheadRef",
  {
    defaultValue: () => null,
  },
);

/** Where a launch's conversation starts from: the session's conversation home, an imported conversation, and taking a conversation over for a new process. */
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
    runsAs: string | null,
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
}

/** Where a launch's conversation starts from: the session's conversation home, an imported conversation, and taking a conversation over for a new process. */
export class ConversationStarts extends Context.Service<
  ConversationStarts,
  ConversationStartsShape
>()("@mend/sessions/engine/provisioning/ConversationStarts") {
  static readonly make: Effect.Effect<
    ConversationStartsShape,
    never,
    | WorkspaceFiles
    | SealantPlatformServices
    | ImportedConversationsRepo
    | SessionPrincipals
    | SessionWords
    | ExecutorLayouts
    | NativeHistories
    | LinuxIdentitiesRepo
    | SharedConversationsRepo
    | SessionHistoryRepo
    | SessionListsRepo
  > = Effect.gen(function* () {
    const { writeWorkspaceFiles } = yield* WorkspaceFiles;
    const sealantProcesses = yield* SealantProcesses;
    const sessions = yield* SessionListsRepo;
    const history = yield* SessionHistoryRepo;
    const importedConversations = yield* ImportedConversationsRepo;

    // Per-person harness homes (docs/adr/0016), `MEND_HARNESS_LAYOUT=person` unless the operator
    // opts out: with `MEND_HARNESS_LAYOUT=shared` and no worktree recorded `person`, a launch
    // reads one row here and runs as before.
    const sharedConversations = yield* SharedConversationsRepo;
    const linuxIdentities = yield* LinuxIdentitiesRepo;
    const { capture } = yield* SessionPrincipals;
    const { noteLaunchWords } = yield* SessionWords;
    const { layoutSteps, requireSharedLoginHolder, conversationSteps } = yield* ExecutorLayouts;
    const { unusedHistoryReplacement } = yield* NativeHistories;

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
      const record = yield* sharedConversations.sharedConversationOf(session.id);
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
      runsAs: string | null,
    ) {
      const imported = yield* undeliveredImportOf(session);
      if (imported === null) return undefined;
      if (!protocol)
        return yield* nativeBootstrapRefused(
          "Send a message to this imported conversation before opening it in a terminal.",
        );
      // agy runs in the person's own home, outside Claude and Codex's shared conversation home.
      const owner = imported.harness === "antigravity" ? runsAs : conversationOwner;
      if (owner !== null && owner !== imported.ownerUserId)
        return yield* nativeBootstrapRefused(
          "Only the person who imported this conversation can start it.",
        );
      const person =
        owner === null
          ? null
          : yield* linuxIdentities
              .ensureIdentity(owner)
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
      const write = (root: string, files: typeof stored) =>
        writeWorkspaceFiles(
          session,
          workspace,
          files.map((file) => ({
            path: `${root}/${file.relativePath}`,
            bytes: file.bytes,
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
      const { harness } = imported;
      if (harness === "antigravity") {
        const database = stored[0];
        if (
          stored.length !== 1 ||
          database === undefined ||
          !isConversationTranscript(harness, imported.nativeId, database.relativePath)
        )
          return yield* nativeBootstrapRefused("The imported Antigravity conversation is missing.");
        // ACP takes cwd on session/resume. Changing the binary steps would break signed state.
        yield* write(as?.places.saved ?? HARNESS_HOME_MOUNT_PATH, stored);
        return { providerSessionId: imported.nativeId, resumePath: null };
      }
      const root =
        conversationOwner === null
          ? HARNESS_HOME_MOUNT_PATH
          : conversationDirOf(HARNESS_HOME_MOUNT_PATH, conversationOwner, session.id);
      const home =
        conversationOwner === null ? HARNESS_HOME_MOUNT_PATH : conversationHomeOf(session.id);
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
            provider: harness,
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
      yield* write(
        root,
        rewritten.files.map((file) => ({
          relativePath: file.relativePath,
          bytes: isTextConversationFile(file.relativePath)
            ? new TextEncoder().encode(file.content)
            : new Uint8Array(Buffer.from(file.content, "latin1")),
        })),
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
          : ((yield* linuxIdentities.identitiesOf([process.runsAs]))[0] ?? null);
      if (!holder && process.runsAs !== null && person === null) return undefined;
      const conversation =
        person === null ? null : yield* sharedConversations.sharedConversationOf(process.sessionId);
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
          const result = yield* sealantProcesses.exec(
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
      const take = yield* sharedConversations.takeConversation(
        sessionId,
        launchId,
        replacedProcess,
      );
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
        linuxIdentities.ensureIdentity(input.conversation.owner),
        linuxIdentities.ensureIdentity(input.sender),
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
        untake: (fence) => sharedConversations.releaseConversation(input.session.id, { fence }),
        ...(input.beforeStop === undefined ? {} : { beforeStop: input.beforeStop }),
        ...(input.replacing === undefined || input.replacing === null
          ? {}
          : {
              keep: (fence: number) =>
                sharedConversations
                  .bindConversation(input.session.id, fence, input.replacing ?? "")
                  .pipe(Effect.asVoid),
            }),
      });
      if (handed.moved) {
        yield* sharedConversations.markConversationShared(input.session.id, owner.accountId);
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
      prepareImportedConversation,
      claudePlanFileFor,
    });
  });
  static readonly layerNoDeps: Layer.Layer<
    ConversationStarts,
    never,
    | WorkspaceFiles
    | SealantPlatformServices
    | ImportedConversationsRepo
    | SessionPrincipals
    | SessionWords
    | ExecutorLayouts
    | NativeHistories
    | LinuxIdentitiesRepo
    | SharedConversationsRepo
    | SessionHistoryRepo
    | SessionListsRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    ConversationStarts,
    never,
    | WorktreesRepo
    | SessionLaunchRecordsRepo
    | SealantPlatformServices
    | ImportedConversationsRepo
    | SessionScopeRegistry
    | DeploymentConfig
    | OrganizationSettingsRepo
    | CaptureRuntime
    | NetworkConfig
    | SessionChannelTokensRepo
    | UserAgentLoginsRepo
    | UserGitAuthorRepo
    | PersonLayoutPlatform
    | HarnessLayoutConfig
    | ResourceStatusReads
    | RemovalFencesRepo
    | ProjectServiceRecipesRepo
    | ResourceRuntime
    | CaptureDrainPolicy
    | OrganizationMembersRepo
    | LinuxIdentitiesRepo
    | SharedConversationsRepo
    | ExecutorRetirementsRepo
    | HarnessLayoutsRepo
    | SessionHistoryRepo
    | SessionRollbacksRepo
    | SessionLifecycleRepo
    | SessionsRepo
    | SessionListsRepo
    | SessionExecutorsRepo
    | SessionCaptureDrainsRepo
    | SessionExecutorEvidenceRepo
    | ConversationTurnsRepo
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(
      Layer.provide(
        Layer.mergeAll(
          SessionPrincipals.layer,
          ExecutorLayouts.layer,
          WorkspaceFiles.layer,
          SessionWords.layer,
          NativeHistories.layer,
        ),
      ),
    ),
  );
}
