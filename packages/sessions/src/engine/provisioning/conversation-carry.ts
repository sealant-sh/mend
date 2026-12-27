import * as path from "node:path";

import type { WorktreesRepo } from "@mend/db";
import {
  SessionListsRepo,
  AgentMemoryRepo,
  SessionProcessesRepo,
  type OrganizationSettingsRepo,
  type UserGitAuthorRepo,
  type RemovalFencesRepo,
  type ProjectServiceRecipesRepo,
  type SessionChannelTokensRepo,
  type HotWorkspacesRepo,
  ProjectRepositories,
  type UserAgentLoginsRepo,
  type SessionHistoryRepo,
  type HarnessLayoutsRepo,
  type SessionProcessObservationsRepo,
  type OrganizationMembersRepo,
  type ExecutorRetirementsRepo,
  type SharedConversationsRepo,
  type LinuxIdentitiesRepo,
  type AgentMemoryHomesRepo,
  type CaptureRetentionRepo,
  type SessionLifecycleRepo,
  type SessionsRepo,
  type SessionLaunchRecordsRepo,
  type SessionCaptureDrainsRepo,
  type SessionExecutorEvidenceRepo,
  type SessionExecutorsRepo,
} from "@mend/db";
import {
  type Project,
  type Session,
  type HistoryAdmissionRefusedError,
  sessionRootOf,
} from "@mend/domain/workbench";
import { type NetworkConfig } from "@mend/network";
import {
  type WorkspaceRef,
  type SealantPlatformError,
  type PersonLayoutPlatform,
  type SealantPlatformServices,
  SealantProcesses,
} from "@mend/sealant";
import {
  harnessHomePathOf,
  processStatePathOf,
  decodeManifest,
  listCaptureFiles,
  BlobStore,
  readCaptureFileBytes,
  type DeploymentConfig,
} from "@mend/store";
import { catchUnlessInterrupted } from "@mend/telemetry";
import { Effect, Cause, Clock, Option, Context, Layer } from "effect";

import { type CaptureRuntime, type CaptureDrainPolicy } from "../../capture-runtime.ts";
import {
  withholdCodexThreadsExec,
  codexMemoryMayStayOn,
  summarisedThreads,
  storedCodexDatabase,
  storedCodexThreadLines,
  type CodexRevision,
  type RolloutFacts,
  readRolloutFacts,
  planCodexCarry,
  prepareCarriedConversations,
  materializeCarriedConversations,
  carryConversationsExec,
  CARRIED_INCOMING,
  parseCarryOutcomes,
} from "../../codex-memory.ts";
import { type HarnessLayoutConfig } from "../../harness-layout-steps.ts";
import { PEOPLE_DIR } from "../../harness-layout.ts";
import { launchesCodex } from "../../harness-seeds.ts";
import {
  HARNESS_HOME_MOUNT_PATH,
  readHarnessStateManifest,
  CARRIED_TRANSCRIPTS,
} from "../../harness-state.ts";
import { personSavedPathOf } from "../../person-deliveries.ts";
import { conversationFilesOf, personalPlaceOf } from "../../person-readers.ts";
import { type ResourceRuntime } from "../../resources/runtime.ts";
import { type ResourceStatusReads } from "../../resources/status-reads.ts";
import { type SessionRepository } from "../../session-repository.ts";
import { type WorkspaceFileError } from "../../workspace-file-error.ts";
import { type PersonExec } from "../executors.ts";
import { CapturedHomes } from "../executors/captured-homes.ts";
import { ExecutorPickups } from "../executors/pickups.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { SessionPrincipals } from "../principals.ts";
import { type SessionScopeRegistry } from "../session-scope-registry.ts";
import { SessionWords } from "../session-words.ts";
import { WorkspaceFiles } from "./workspace-files.ts";

/** Said when another person's session holds the same conversation (review of mend#567). */
const PRE_RELEASE_COPY_REFUSED_WORDS =
  "conversation from before per-person homes not copied · another person's session in this worktree holds it too";

/** Said when a conversation from before per-person homes is over what a start copies. */
const preReleaseTooLargeWords = (bytes: number) =>
  `conversation from before per-person homes not copied · ${Math.ceil(bytes / (1024 * 1024))} MB is over the 64 MB a start copies`;

/** Conversations carried between homes: other people's Codex threads withheld, a person's own Codex conversations carried in, and a conversation from before the per-person layout copied over. */
export interface ConversationCarriesShape {
  /**
   * Codex's memory (docs/adr/0009, "Codex"): the person's own Codex conversations on the
   * project, laid into this session's home before Codex starts. In full, the few Codex would
   * summarise and has not; as stubs, the ones it has summarised, so it keeps their summaries.
   * Never a conversation already in the home that Mend did not carry, and never one from this
   * worktree in capture mode, whose sessions share the home.
   */
  readonly carryCodexConversations: (
    session: Session,
    project: Project,
    workspace: WorkspaceRef,
    as?: PersonExec,
  ) => Effect.Effect<
    string[],
    WorkspaceFileError | SealantPlatformError | HistoryAdmissionRefusedError
  >;
  /**
   * Capture mode, before a Codex starts in a worktree's home that is the launcher's (a launch,
   * or a later run in their own executor): every conversation there that is not the
   * launcher's comes out of Codex's memory (`CODEX_WITHHOLD_PROGRAM`), or Codex would
   * summarise other people's conversations into the launcher's memory at its next turn. The
   * launcher's own: their sessions' conversations in this worktree and what this launch
   * carried. When that cannot be done (no node, no `node:sqlite`, a renamed state database, a
   * database another Codex held past the wait), this launch's Codex starts with its memory
   * off. Answers whether it may keep it on. A join never comes here.
   */
  readonly withholdCodexThreads: (
    session: Session,
    workspace: WorkspaceRef,
    argv: readonly string[],
    carried: readonly string[],
  ) => Effect.Effect<boolean>;
  /**
   * A session's conversation from before its worktree ran per person (docs/adr/0016, decision
   * 14): when it resumes in a person executor and its owner's saved directory does not hold
   * it, its files are copied by exact provider session id from the worktree's last
   * `shared`-layout capture (the final flush of the last shared executor) into their `P`, only
   * where nothing is. Nothing is moved or deleted: the old captures keep it. Never fails the
   * start; a copy that cannot be made is said in the log.
   */
  readonly copyPreReleaseConversation: (
    session: Session,
    workspace: WorkspaceRef,
    as: PersonExec,
    harness: string,
    providerSessionId: string | null,
  ) => Effect.Effect<void>;
}

/** Conversations carried between homes: other people's Codex threads withheld, a person's own Codex conversations carried in, and a conversation from before the per-person layout copied over. */
export class ConversationCarries extends Context.Service<
  ConversationCarries,
  ConversationCarriesShape
>()("@mend/sessions/engine/provisioning/ConversationCarries") {
  static readonly make: Effect.Effect<
    ConversationCarriesShape,
    never,
    | WorkspaceFiles
    | SealantPlatformServices
    | SessionPrincipals
    | SessionWords
    | ExecutorPickups
    | CapturedHomes
    | AgentMemoryRepo
    | SessionListsRepo
    | SessionProcessesRepo
    | ProjectRepositories
  > = Effect.gen(function* () {
    const { writeWorkspaceFiles } = yield* WorkspaceFiles;

    // Capture the layer's clock for synchronous protocol callbacks as well as engine effects.
    // Epoch milliseconds remain comparable with persisted records and platform timestamps.
    const clock = yield* Clock.Clock;
    const sealantProcesses = yield* SealantProcesses;
    const sessions = yield* SessionListsRepo;
    const projectRepositories = yield* ProjectRepositories;
    const agentMemory = yield* AgentMemoryRepo;
    const processes = yield* SessionProcessesRepo;
    const { capture } = yield* SessionPrincipals;
    const { noteLaunchWords } = yield* SessionWords;
    const { execAsPerson } = yield* ExecutorPickups;
    const { inOneReadPass } = yield* CapturedHomes;

    /**
     * Capture mode, before a Codex starts in a worktree's home that is the launcher's (a launch,
     * or a later run in their own executor): every conversation there that is not the
     * launcher's comes out of Codex's memory (`CODEX_WITHHOLD_PROGRAM`), or Codex would
     * summarise other people's conversations into the launcher's memory at its next turn. The
     * launcher's own: their sessions' conversations in this worktree and what this launch
     * carried. When that cannot be done (no node, no `node:sqlite`, a renamed state database, a
     * database another Codex held past the wait), this launch's Codex starts with its memory
     * off. Answers whether it may keep it on. A join never comes here.
     */
    const withholdCodexThreads = Effect.fnUntraced(function* (
      session: Session,
      workspace: WorkspaceRef,
      argv: ReadonlyArray<string>,
      carried: ReadonlyArray<string>,
    ) {
      if (capture === null || !launchesCodex(argv)) return true;
      const members = (yield* sessions.listForWorktree(session.worktreeId)).filter(
        (member) => member.ownerUserId !== null && member.ownerUserId === session.ownerUserId,
      );
      const rows =
        members.length === 0
          ? []
          : yield* processes.listForSessions(members.map((member) => member.id));
      const own = [
        ...new Set([
          ...rows.flatMap((row) =>
            row.harness === "codex" && row.providerSessionId !== null
              ? [row.providerSessionId]
              : [],
          ),
          ...carried,
        ]),
      ];
      const result = yield* sealantProcesses
        .exec(workspace.id, withholdCodexThreadsExec(HARNESS_HOME_MOUNT_PATH, own))
        .pipe(
          Effect.catch((error) =>
            Effect.succeed({ exitCode: -1, stdout: "", stderr: error.message }),
          ),
        );
      const mayStayOn = codexMemoryMayStayOn(result.exitCode, result.stdout);
      if (!mayStayOn) {
        yield* Effect.logInfo(
          "session engine: codex memory off for this launch · other people's conversations in the home could not be withheld",
        ).pipe(
          Effect.annotateLogs({
            sessionId: session.id,
            exitCode: result.exitCode,
            said: result.stdout.trim() || result.stderr.trim(),
          }),
        );
      }
      return mayStayOn;
    });

    /**
     * Codex's memory (docs/adr/0009, "Codex"): the person's own Codex conversations on the
     * project, laid into this session's home before Codex starts. In full, the few Codex would
     * summarise and has not; as stubs, the ones it has summarised, so it keeps their summaries.
     * Never a conversation already in the home that Mend did not carry, and never one from this
     * worktree in capture mode, whose sessions share the home.
     */
    const carryCodexConversations = Effect.fn("SessionEngine.carryCodexConversations")(function* (
      session: Session,
      project: Project,
      workspace: WorkspaceRef,
      /**
       * A person's own conversations, into their saved directory `P` (where `R`'s Codex sessions
       * link to), listed in `P/.mend-saved`, as them (docs/adr/0016, decision 9).
       */
      as?: PersonExec,
    ) {
      const owner = as === undefined ? session.ownerUserId : as.person.accountId;
      if (session.harness !== "codex" || owner === null) return [];
      const stored = yield* agentMemory.forLaunch(owner, project.id);
      const summarised = yield* summarisedThreads(storedCodexDatabase(stored));
      const imported = storedCodexThreadLines(stored);
      const others = (yield* sessions.listForProject(project.id)).filter(
        (other) =>
          other.id !== session.id &&
          other.ownerUserId === owner &&
          other.harness === "codex" &&
          (capture === null || other.worktreeId !== session.worktreeId),
      );
      const repository = yield* projectRepositories.ofProject(project);
      const revisions: Array<CodexRevision> = [];
      const facts = new Map<string, RolloutFacts>();
      // A conversation an agent holds right now is still going: never carried in full.
      const live = new Set<string>();
      const rows =
        others.length === 0
          ? []
          : yield* processes.listForSessions(others.map((other) => other.id));
      for (const row of rows) {
        if (row.harness !== "codex") continue;
        if (row.exitedAt === null) {
          if (row.providerSessionId !== null) live.add(row.providerSessionId);
          continue;
        }
        const stateDir = processStatePathOf(repository.storePath, row.sessionId, row.id);
        const manifest = yield* readHarnessStateManifest(stateDir, row.sessionId).pipe(
          Effect.option,
        );
        if (Option.isNone(manifest) || manifest.value.providerSessionId === null) continue;
        const transcriptPath = path.join(stateDir, "transcript.native");
        const read = yield* readRolloutFacts(transcriptPath);
        if (read === null) continue;
        facts.set(transcriptPath, read);
        revisions.push({
          providerSessionId: manifest.value.providerSessionId,
          transcriptPath,
          capturedAt: new Date(manifest.value.capturedAt),
        });
      }
      const plan = planCodexCarry({
        revisions,
        facts,
        summarised,
        imported,
        live,
        now: clock.currentTimeMillisUnsafe(),
      });
      if (plan.full.length === 0 && plan.stubs.length === 0) return [];
      const files = yield* prepareCarriedConversations(plan);
      if (files.length === 0) return [];
      let outcomes: ReadonlyArray<{ readonly outcome: string; readonly id: string }>;
      if (capture === null) {
        outcomes = yield* materializeCarriedConversations(
          harnessHomePathOf(repository.storePath, session.id),
          files,
        );
      } else if (as !== undefined) {
        const carry = carryConversationsExec(as.places.saved, files, {
          listed: personSavedPathOf(CARRIED_TRANSCRIPTS),
          incoming: personSavedPathOf(CARRIED_INCOMING),
        });
        yield* writeWorkspaceFiles(session, workspace, carry.staged, "workspace-files", as);
        const result = yield* execAsPerson(workspace, as, carry.argv);
        outcomes = parseCarryOutcomes(result.stdout);
      } else {
        const carry = carryConversationsExec(HARNESS_HOME_MOUNT_PATH, files);
        yield* writeWorkspaceFiles(session, workspace, carry.staged);
        const result = yield* sealantProcesses.exec(workspace.id, carry.argv);
        outcomes = parseCarryOutcomes(result.stdout);
      }
      const count = (outcome: string) =>
        outcomes.filter((candidate) => candidate.outcome === outcome).length;
      yield* Effect.logInfo("session engine: codex conversations carried").pipe(
        Effect.annotateLogs({
          sessionId: session.id,
          full: plan.full.length,
          stubs: plan.stubs.length,
          written: count("written"),
          present: count("present"),
          own: count("own"),
          failed: outcomes
            .filter((outcome) => outcome.outcome === "error")
            .map((outcome) => outcome.id)
            .join(", "),
        }),
      );
      return outcomes.flatMap((outcome) =>
        outcome.outcome === "written" || outcome.outcome === "present" ? [outcome.id] : [],
      );
    });

    /** Where each harness keeps a conversation's files, relative to a home (decision 14). */
    const CONVERSATION_ROOTS: Readonly<Record<string, ReadonlyArray<string>>> = {
      claude: [".claude/projects"],
      codex: [".codex/sessions", ".codex/archived_sessions"],
      pi: [".pi/agent/sessions"],
    };

    /** The most a pre-release conversation copy carries in one start. */
    const PRE_RELEASE_COPY_MAX_BYTES = 64 * 1024 * 1024;

    /**
     * A session's conversation from before its worktree ran per person (docs/adr/0016, decision
     * 14): when it resumes in a person executor and its owner's saved directory does not hold
     * it, its files are copied by exact provider session id from the worktree's last
     * `shared`-layout capture (the final flush of the last shared executor) into their `P`, only
     * where nothing is. Nothing is moved or deleted: the old captures keep it. Never fails the
     * start; a copy that cannot be made is said in the log.
     */
    const copyPreReleaseConversation = Effect.fnUntraced(
      function* (
        session: Session,
        workspace: WorkspaceRef,
        as: PersonExec,
        harness: string,
        providerSessionId: string | null,
      ) {
        const roots = CONVERSATION_ROOTS[harness];
        if (capture === null || providerSessionId === null || roots === undefined) return;
        const blobs = capture.blobs;
        const manifestOf = (row: { readonly manifestKey: string }) =>
          blobs
            .get(row.manifestKey)
            .pipe(Effect.flatMap((bytes) => decodeManifest(row.manifestKey, bytes)));
        const listUnder = (manifest: Parameters<typeof listCaptureFiles>[0], root: string) =>
          Effect.forEach(roots, (dir) =>
            listCaptureFiles(manifest, "workspace", `${root}/${dir}`).pipe(
              Effect.provideService(BlobStore, blobs),
              Effect.orElseSucceed(() => []),
            ),
          ).pipe(Effect.map((lists) => lists.flat()));
        const filesOf = (
          listed: ReadonlyArray<{
            readonly path: string;
            readonly entry: { readonly kind: string; readonly size?: number };
          }>,
          root: string,
        ) => {
          const files = listed.filter((file) => file.entry.kind === "file");
          const relative = new Map(
            files.flatMap((file) =>
              file.path.startsWith(`${root}/`)
                ? [[file.path.slice(root.length + 1), file] as const]
                : [],
            ),
          );
          return conversationFilesOf(harness, providerSessionId, [...relative.keys()]).flatMap(
            (at) => {
              const file = relative.get(at);
              return file === undefined ? [] : [{ relative: at, file }];
            },
          );
        };
        const place = personalPlaceOf(as.person.accountId);
        const chain = [...(yield* capture.chains.listChain(sessionRootOf(session)))].toSorted(
          (left, right) => left.n - right.n,
        );
        const head = chain.at(-1);
        if (head === undefined) return;
        const headManifest = yield* manifestOf(head);
        // Theirs already: nothing to copy.
        if (filesOf(yield* listUnder(headManifest, place.root), place.root).length > 0) return;
        // Someone else's session in the worktree is known to hold this conversation: a terminal
        // agent's harvest in a home two people shared took the newest transcript there, which
        // could be the other person's. Never carried into this person's directory (review of
        // mend#567, P2-2). One read.
        const others = (yield* sessions.listForWorktree(session.worktreeId)).filter(
          (member) => member.id !== session.id && member.ownerUserId !== as.person.accountId,
        );
        const othersRows =
          others.length === 0
            ? []
            : yield* processes.listForSessions(others.map((member) => member.id));
        if (
          others.some((member) => member.providerSessionId === providerSessionId) ||
          othersRows.some((row) => row.providerSessionId === providerSessionId)
        ) {
          yield* Effect.logWarning(
            "session engine: a conversation from before per-person homes was not copied · another person's session holds it too",
          ).pipe(Effect.annotateLogs({ sessionId: session.id }));
          yield* noteLaunchWords(session.id, PRE_RELEASE_COPY_REFUSED_WORDS).pipe(
            Effect.ignore({
              log: "Warn",
              message: "session engine: note launch words failed; skipped",
            }),
          );
          return;
        }
        // The last capture with no person's saved directory in it: a worktree is shared up to
        // its first person executor and person ever after, so one binary search finds the edge.
        // Mend's own capture 0 holds no harness at all and is never the answer.
        const holdsPeople = (row: (typeof chain)[number]) =>
          manifestOf(row).pipe(
            Effect.flatMap((manifest) =>
              listCaptureFiles(manifest, "workspace", `harness/${PEOPLE_DIR}`).pipe(
                Effect.provideService(BlobStore, blobs),
              ),
            ),
            Effect.map((listed) => listed.length > 0),
            // Unreadable reads as person: the search only moves earlier past it.
            Effect.orElseSucceed(() => true),
          );
        const candidates = chain.filter((row) => row.n > 0);
        let low = 0;
        let high = candidates.length - 1;
        let edge = -1;
        while (low <= high) {
          const middle = Math.floor((low + high) / 2);
          const row = candidates[middle];
          if (row === undefined) break;
          if (yield* holdsPeople(row)) {
            high = middle - 1;
          } else {
            edge = middle;
            low = middle + 1;
          }
        }
        // From that edge back, the first capture holding any of this harness's conversations and
        // no person's directory: a capture with no harness files (a section left out) is skipped.
        let source: (typeof chain)[number] | null = null;
        let sourceManifest = headManifest;
        let found: ReturnType<typeof filesOf> = [];
        for (let index = edge; index >= 0; index--) {
          const row = candidates[index];
          if (row === undefined) break;
          if (yield* holdsPeople(row)) continue;
          const manifest = yield* manifestOf(row).pipe(Effect.option);
          if (Option.isNone(manifest)) continue;
          const listed = yield* listUnder(manifest.value, "harness");
          if (listed.filter((file) => file.entry.kind === "file").length === 0) continue;
          source = row;
          sourceManifest = manifest.value;
          found = filesOf(listed, "harness");
          break;
        }
        // A person executor captures the old shared home as it found it: the head holds the
        // same files when no shared capture can be read any more.
        if (source === null) {
          source = head;
          sourceManifest = headManifest;
          found = filesOf(yield* listUnder(headManifest, "harness"), "harness");
        }
        if (found.length === 0) return;
        const total = found.reduce((sum, { file }) => sum + (file.entry.size ?? 0), 0);
        if (total > PRE_RELEASE_COPY_MAX_BYTES) {
          yield* Effect.logWarning(
            "session engine: a conversation from before per-person homes is too large to copy",
          ).pipe(Effect.annotateLogs({ sessionId: session.id, bytes: total }));
          yield* noteLaunchWords(session.id, preReleaseTooLargeWords(total)).pipe(
            Effect.ignore({
              log: "Warn",
              message: "session engine: note launch words failed; skipped",
            }),
          );
          return;
        }
        const bytes = yield* Effect.forEach(found, ({ relative, file }) =>
          readCaptureFileBytes(sourceManifest, "workspace", file.path).pipe(
            Effect.provideService(BlobStore, blobs),
            Effect.map((content) => ({
              path: `${as.places.saved}/${relative}`,
              bytes: content,
              absent: true,
            })),
          ),
        );
        yield* writeWorkspaceFiles(session, workspace, bytes, "workspace-files", as);
        yield* Effect.logInfo(
          "session engine: a conversation from before per-person homes copied into its owner's saved directory · observed",
        ).pipe(
          Effect.annotateLogs({
            sessionId: session.id,
            capture: source.n,
            files: found.length,
          }),
        );
      },
      (effect, session) =>
        inOneReadPass(effect).pipe(
          catchUnlessInterrupted((cause) =>
            Effect.logWarning(
              "session engine: a conversation from before per-person homes was not copied",
            ).pipe(Effect.annotateLogs({ sessionId: session.id, cause: Cause.pretty(cause) })),
          ),
        ),
    );

    return ConversationCarries.of({
      carryCodexConversations,
      withholdCodexThreads,
      copyPreReleaseConversation,
    });
  });
  static readonly layerNoDeps: Layer.Layer<
    ConversationCarries,
    never,
    | WorkspaceFiles
    | SealantPlatformServices
    | SessionPrincipals
    | SessionWords
    | ExecutorPickups
    | CapturedHomes
    | AgentMemoryRepo
    | SessionListsRepo
    | SessionProcessesRepo
    | ProjectRepositories
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    ConversationCarries,
    never,
    | WorktreesRepo
    | SealantPlatformServices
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
    | SessionRepository
    | HotWorkspacesRepo
    | CaptureDrainPolicy
    | ResourceRuntime
    | UserAgentLoginsRepo
    | PersonLayoutPlatform
    | HarnessLayoutConfig
    | OrganizationMembersRepo
    | ExecutorRetirementsRepo
    | HarnessLayoutsRepo
    | SharedConversationsRepo
    | LinuxIdentitiesRepo
    | AgentMemoryRepo
    | AgentMemoryHomesRepo
    | SessionHistoryRepo
    | CaptureRetentionRepo
    | SessionLifecycleRepo
    | SessionsRepo
    | SessionListsRepo
    | SessionLaunchRecordsRepo
    | SessionCaptureDrainsRepo
    | SessionExecutorEvidenceRepo
    | SessionExecutorsRepo
    | SessionProcessesRepo
    | SessionProcessObservationsRepo
    | ProjectRepositories
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(
      Layer.provide(
        Layer.mergeAll(
          SessionPrincipals.layer,
          WorkspaceFiles.layer,
          ExecutorPickups.layer,
          SessionWords.layer,
          CapturedHomes.layer,
        ),
      ),
    ),
  );
}
