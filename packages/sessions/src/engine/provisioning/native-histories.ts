import {
  prepareNativeHistorySeed,
  type AgentStartOptions,
  nativeHistoryPaths,
  NativeHistoryError,
} from "@mend/agent-protocol";
import type { WorktreesRepo } from "@mend/db";
import {
  LinuxIdentitiesRepo,
  SessionHistoryRepo,
  SessionRollbacksRepo,
  ConversationTurnsRepo,
  type SessionsRepo,
  type OrganizationSettingsRepo,
  type SessionChannelTokensRepo,
  type UserAgentLoginsRepo,
  type UserGitAuthorRepo,
  type RemovalFencesRepo,
  type ProjectServiceRecipesRepo,
  type OrganizationMembersRepo,
  type ExecutorRetirementsRepo,
  type HarnessLayoutsRepo,
  type SharedConversationsRepo,
  type SessionExecutorsRepo,
  type SessionCaptureDrainsRepo,
  type SessionExecutorEvidenceRepo,
  type SessionListsRepo,
} from "@mend/db";
import type {
  SessionId,
  CheckpointId,
  AgentTurnId,
  Sha,
  SealantRunId,
  SessionProcessId,
  ContextSnapshotId,
} from "@mend/domain";
import type { SpeedMode } from "@mend/domain/workbench";
import type {
  Session,
  NativeHistorySeed,
  TurnBoundaryId,
  NativeSeedId,
  NativeFileRef,
  EffortLevel,
} from "@mend/domain/workbench";
import type { NetworkConfig } from "@mend/network";
import {
  SealantPlatformError,
  PersonLayoutPlatform,
  type WorkspaceRef,
  type SealantPlatformServices,
  SealantProcesses,
} from "@mend/sealant";
import type { DeploymentConfig } from "@mend/store";
import { Effect, Schema, Layer } from "effect";
import * as Context from "effect/Context";

import type { CaptureRuntime } from "../../capture-runtime.ts";
import {
  isConversationHarness,
  type ConversationHarness,
  conversationDirOf,
  conversationHomeOf,
} from "../../conversation-home.ts";
import type { HarnessLayoutConfig } from "../../harness-layout-steps.ts";
import { processUserOf } from "../../harness-layout.ts";
import { HARNESS_HOME_MOUNT_PATH } from "../../harness-state.ts";
import { historyBindingPaths } from "../../history-binding.ts";
import { nativeSeedProbeArgv, nativeHistoryReadArgv } from "../../native-fork-seed.ts";
import { personPlacesOf } from "../../person-deliveries.ts";
import type { ResourceStatusReads } from "../../resources/status-reads.ts";
import type { PersonExec } from "../executors.ts";
import { ExecutorLayouts } from "../executors/layouts.ts";
import { ExecutorPickups } from "../executors/pickups.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { SessionPrincipals } from "../principals.ts";
import { LaunchRefusedError, LaunchStepFailedError } from "../refusals.ts";
import type { SessionScopeRegistry } from "../session-scope-registry.ts";
import { WorkspaceFiles } from "./workspace-files.ts";

export const nativeBootstrapRefused = (message: string) =>
  new LaunchRefusedError({ reason: "native-fork", message: message });

/** An agent's native history placed in a workspace: a fork's seed delivered, its paths bound, and an unused replacement found. */
export interface NativeHistoriesShape {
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
          readonly effort: EffortLevel | null;
          readonly harness: "claude" | "codex" | "antigravity";
          readonly interactionMode: "default" | "plan";
          readonly speed?: SpeedMode;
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

/** An agent's native history placed in a workspace: a fork's seed delivered, its paths bound, and an unused replacement found. */
export class NativeHistories extends Context.Service<NativeHistories, NativeHistoriesShape>()(
  "@mend/sessions/engine/provisioning/NativeHistories",
) {
  static readonly make: Effect.Effect<
    NativeHistoriesShape,
    never,
    | WorkspaceFiles
    | SealantPlatformServices
    | PersonLayoutPlatform
    | SessionPrincipals
    | ExecutorLayouts
    | ExecutorPickups
    | LinuxIdentitiesRepo
    | SessionHistoryRepo
    | SessionRollbacksRepo
    | ConversationTurnsRepo
  > = Effect.gen(function* () {
    const { writeWorkspaceFiles } = yield* WorkspaceFiles;
    const sealantProcesses = yield* SealantProcesses;
    const conversations = yield* ConversationTurnsRepo;
    const history = yield* SessionHistoryRepo;
    const sessionRollbacks = yield* SessionRollbacksRepo;

    // Per-person harness homes (docs/adr/0016), `MEND_HARNESS_LAYOUT=person` unless the operator
    // opts out: with `MEND_HARNESS_LAYOUT=shared` and no worktree recorded `person`, a launch
    // reads one row here and runs as before.
    const harnessLayouts = yield* LinuxIdentitiesRepo;
    const personPlatform = yield* PersonLayoutPlatform;
    const { capture } = yield* SessionPrincipals;
    const { executorLayoutOf } = yield* ExecutorLayouts;
    const { execAsPerson } = yield* ExecutorPickups;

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
                ? sealantProcesses.exec(workspace.id, argv)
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
          sealantProcesses.exec(workspace.id, nativeHistoryReadArgv(root, relative)).pipe(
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
        const position = yield* sessionRollbacks.historyPosition(session.id);
        const turns = yield* conversations.listTurns(session.id).pipe(Effect.orDie);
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
        const turns = yield* conversations.listTurns(session.id).pipe(Effect.orDie);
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

    return NativeHistories.of({
      prepareNativeFork,
      unusedHistoryReplacement,
      boundNativePaths,
      deliverNativeBootstrap,
    });
  });
  static readonly layerNoDeps: Layer.Layer<
    NativeHistories,
    never,
    | WorkspaceFiles
    | SealantPlatformServices
    | PersonLayoutPlatform
    | SessionPrincipals
    | ExecutorLayouts
    | ExecutorPickups
    | LinuxIdentitiesRepo
    | SessionHistoryRepo
    | SessionRollbacksRepo
    | ConversationTurnsRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    NativeHistories,
    never,
    | WorktreesRepo
    | SealantPlatformServices
    | (
        | SessionsRepo
        | SessionScopeRegistry
        | DeploymentConfig
        | OrganizationSettingsRepo
        | CaptureRuntime
        | NetworkConfig
      )
    | SessionChannelTokensRepo
    | UserAgentLoginsRepo
    | UserGitAuthorRepo
    | PersonLayoutPlatform
    | HarnessLayoutConfig
    | ResourceStatusReads
    | RemovalFencesRepo
    | ProjectServiceRecipesRepo
    | OrganizationMembersRepo
    | LinuxIdentitiesRepo
    | ExecutorRetirementsRepo
    | HarnessLayoutsRepo
    | SharedConversationsRepo
    | SessionHistoryRepo
    | SessionRollbacksRepo
    | SessionExecutorsRepo
    | SessionCaptureDrainsRepo
    | SessionExecutorEvidenceRepo
    | SessionListsRepo
    | ConversationTurnsRepo
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(
      Layer.provide(
        Layer.mergeAll(
          ExecutorPickups.layer,
          WorkspaceFiles.layer,
          SessionPrincipals.layer,
          ExecutorLayouts.layer,
        ),
      ),
    ),
  );
}
