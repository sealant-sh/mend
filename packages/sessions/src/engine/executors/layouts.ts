import type {
  OrganizationSettingsRepo,
  SessionCaptureDrainsRepo,
  SessionExecutorEvidenceRepo,
  SessionListsRepo,
  SessionsRepo,
  WorktreesRepo,
} from "@mend/db";
import {
  SessionExecutorsRepo,
  SessionChannelTokensRepo,
  UserGitAuthorRepo,
  HarnessLayoutsRepo,
  LinuxIdentitiesRepo,
  SharedConversationsRepo,
  ExecutorRetirementsRepo,
  OrganizationMembersRepo,
  UserAgentLoginsRepo,
  SessionHistoryRepo,
} from "@mend/db";
import { SealantWorkspaceId } from "@mend/domain";
import {
  type Session,
  type SessionProcess,
  type HarnessLayout,
  RollbackRefusedError,
  sessionRootOf,
} from "@mend/domain/workbench";
import type { NetworkConfig } from "@mend/network";
import {
  forkSealantBackground,
  PersonLayoutPlatform,
  SealantProcesses,
  type SealantPlatformServices,
} from "@mend/sealant";
import type { DeploymentConfig } from "@mend/store";
import { Effect, Context, Layer, Scope } from "effect";

import type { CaptureRuntime } from "../../capture-runtime.ts";
import { makeConversationSteps } from "../../conversation-steps.ts";
import type { ConversationSteps } from "../../conversation-steps.ts";
import { makeHarnessLayoutSteps, HarnessLayoutConfig } from "../../harness-layout-steps.ts";
import type { HarnessLayoutSteps } from "../../harness-layout-steps.ts";
import { HARNESS_HOME_MOUNT_PATH } from "../../harness-state.ts";
import { SHARED_PLACE, conversationPlaceOf, type ConversationPlace } from "../../person-readers.ts";
import { RETIRING_REFUSAL, retirementRefusalOf } from "../../pre-release.ts";
import { ExecutorIdentity } from "../capture/executor-identity.ts";
import { rollbackRefused } from "../executors.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { SessionPrincipals } from "../principals.ts";
import { SessionBusyError } from "../refusals.ts";
import { SessionScopeRegistry } from "../session-scope-registry.ts";
import { ExecutorPickups } from "./pickups.ts";

/** What ExecutorLayouts offers the rest of the engine. */
export interface ExecutorLayoutsShape {
  readonly layoutSteps: HarnessLayoutSteps;
  readonly conversationSteps: ConversationSteps;
  readonly executorLayoutOf: (
    session: Session,
    workspaceId: SealantWorkspaceId | null,
  ) => Effect.Effect<"person" | "shared">;
  readonly conversationPlaceFor: (
    session: Session,
    workspaceId: SealantWorkspaceId | null,
    harness: string,
  ) => Effect.Effect<ConversationPlace | null>;
  readonly bindConversationProcess: (
    agentProcess: SessionProcess,
    fence: number,
  ) => Effect.Effect<undefined, SessionBusyError>;
  readonly retirementRefusalFor: (
    workspaceId: SealantWorkspaceId | null,
    actor: string | null,
  ) => Effect.Effect<string | null>;
  readonly turnsBeingQueued: Map<string, number>;
  readonly requireSharedLoginHolder: (
    session: Session,
    actor: string,
  ) => Effect.Effect<void, RollbackRefusedError>;
  readonly requireReplacementSender: (
    session: Session,
    actor: string | null,
  ) => Effect.Effect<void, RollbackRefusedError>;
}

/**
 * How an executor's homes are laid out (docs/adr/0016): the layout steps, shared conversations,
 * where a session's conversation lives in its captures, and who may start in an executor.
 */
export class ExecutorLayouts extends Context.Service<ExecutorLayouts, ExecutorLayoutsShape>()(
  "@mend/sessions/engine/executors/ExecutorLayouts",
) {
  static readonly make: Effect.Effect<
    ExecutorLayoutsShape,
    never,
    | SessionPrincipals
    | Scope.Scope
    | SealantPlatformServices
    | ExecutorIdentity
    | SessionChannelTokensRepo
    | UserAgentLoginsRepo
    | ExecutorPickups
    | PersonLayoutPlatform
    | HarnessLayoutConfig
    | OrganizationMembersRepo
    | ExecutorRetirementsRepo
    | HarnessLayoutsRepo
    | SharedConversationsRepo
    | LinuxIdentitiesRepo
    | SessionHistoryRepo
    | SessionExecutorsRepo
  > = Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const channelTokens = yield* SessionChannelTokensRepo;
    const sessions = yield* SessionExecutorsRepo;
    const agentLogins = yield* UserAgentLoginsRepo;
    const history = yield* SessionHistoryRepo;
    const organizations = yield* OrganizationMembersRepo;
    // Per-person harness homes (docs/adr/0016), `MEND_HARNESS_LAYOUT=person` unless the operator
    // opts out: with `MEND_HARNESS_LAYOUT=shared` and no worktree recorded `person`, a launch
    // reads one row here and runs as before.
    const sharedConversations = yield* SharedConversationsRepo;
    const executorRetirements = yield* ExecutorRetirementsRepo;
    const harnessLayouts = yield* HarnessLayoutsRepo;
    const harnessLayoutConfig = yield* HarnessLayoutConfig;
    const personPlatform = yield* PersonLayoutPlatform;
    const { mendOrigin, capture } = yield* SessionPrincipals;
    const { mintIdentityTicket, discardPickup, mintWriteTokenTicket, endWriteToken } =
      yield* ExecutorPickups;
    const { executorLaunchIdOf } = yield* ExecutorIdentity;

    const layoutSteps = makeHarnessLayoutSteps({
      flag: harnessLayoutConfig.flag,
      ...(harnessLayoutConfig.loginReleaseGrace === undefined
        ? {}
        : { loginReleaseGrace: harnessLayoutConfig.loginReleaseGrace }),
      repo: harnessLayouts,
      identities: yield* LinuxIdentitiesRepo,
      platform: personPlatform,
      organizations,
      sealant: yield* SealantProcesses,
      harnessHome: HARNESS_HOME_MOUNT_PATH,
      origin: mendOrigin,
      fork: (effect) => effect.pipe(forkSealantBackground(scope), Effect.asVoid),
      anyRecorded: yield* harnessLayouts.anyRecorded(),
      identityTicket: (input) => mintIdentityTicket(input),
      discardTicket: (ticket) => discardPickup(ticket),
      revokePersonToken: (launchId, accountId, issuedBefore) =>
        channelTokens.revokePerson(launchId, accountId, issuedBefore),
      writeTokenTicket: (input) => mintWriteTokenTicket(input),
      endWriteToken: (ticket) => endWriteToken(ticket),
      selectedOnly: (accountId) =>
        agentLogins.forUser(accountId).pipe(Effect.map((setting) => setting.selectedOnly)),
    });

    // A shared conversation's home and its restart path (docs/adr/0016, decision 6): reached
    // only for a protocol Claude or Codex session in a person-layout executor.
    const conversationSteps = makeConversationSteps({
      platform: personPlatform,
      sealant: yield* SealantProcesses,
      places: { harnessHome: HARNESS_HOME_MOUNT_PATH },
    });

    /**
     * Commit a capture from the session's durable harness home — the crash path. The
     * workspace died before the exec harvest could reach it, but the mounted harness home
     * kept everything the harness wrote. Reads the store directly and writes the same
     * capture the exec harvest would (transcript, canonical, manifest) into the newest
     * matching agent process's directory. No `harness-state.tar.gz`: a session whose harness
     * home holds live state never restores from an archive. Null when nothing is
     * recoverable — an absent home, no transcript yet, a transcript-less harness.
     */
    /**
     * Capture mode's harvest (ADR-0002 "harvestFromHarnessHome"): the harness home rides the
     * workspace class of every capture under `harness/`; the newest transcript there is
     * streamed into the process's state dir — a 76 MB codex rollout is never buffered — and
     * the manifest commits it exactly as the co-located harvest does.
     */
    /**
     * The layout of the executor a session's process ran in: its launch's, else the worktree's
     * own, which a `person` worktree never leaves.
     */
    const executorLayoutOf = Effect.fnUntraced(function* (
      session: Session,
      workspaceId: SealantWorkspaceId | null,
    ) {
      const launchId =
        workspaceId === null ? null : yield* executorLaunchIdOf(session, workspaceId);
      const layout: HarnessLayout =
        launchId !== null
          ? yield* layoutSteps.layoutOfLaunch(launchId)
          : (yield* harnessLayouts.worktreeLayout(session.worktreeId)).layout === "person"
            ? "person"
            : "shared";
      return layout;
    });

    /**
     * Where a session's process read and wrote its conversation and memory in the worktree's
     * captures (docs/adr/0016, decision 12): by the layout of the executor it ran in, else the
     * worktree's own layout, which a `person` worktree never leaves. With the flag off and
     * nothing recorded, the shared home with no read at all. Null: its person is not known.
     */
    const conversationPlaceFor = Effect.fnUntraced(function* (
      session: Session,
      workspaceId: SealantWorkspaceId | null,
      harness: string,
    ) {
      const binding = yield* history.nativeBinding?.(session.id) ?? Effect.succeed(null);
      if (binding?.location === "holderHome") return SHARED_PLACE;
      if (binding !== null)
        return conversationPlaceOf({
          layout: "person",
          person: binding.ownerId,
          sharedConversation: {
            owner: binding.ownerId,
            sessionId: session.id,
            revisionKey: binding.key,
          },
          harness,
        });
      if (capture === null || !layoutSteps.personPossible()) return SHARED_PLACE;
      const layout = yield* executorLayoutOf(session, workspaceId);
      // A conversation moved into `C` (shared control, Delivery 17) is read there, whoever's
      // process ran it; else the owner's own saved directory.
      const shared =
        layout === "person" ? yield* sharedConversations.sharedConversationOf(session.id) : null;
      return conversationPlaceOf({
        layout,
        person: session.ownerUserId,
        harness,
        sharedConversation: shared === null ? null : { owner: shared.owner, sessionId: session.id },
      });
    });

    /**
     * A conversation's process started on a take: bound to its fence, or, fenced out by a newer
     * take, refused (the caller closes what it opened).
     */
    const bindConversationProcess = Effect.fnUntraced(function* (
      agentProcess: SessionProcess,
      fence: number,
    ) {
      const bound = yield* sharedConversations.bindConversation(
        agentProcess.sessionId,
        fence,
        agentProcess.id,
      );
      if (!bound) {
        return yield* new SessionBusyError({
          reason: "conversation-taken",
          message:
            "Another start took this conversation while this one was starting, so this one was stopped.",
        });
      }
      conversationSteps.started(
        agentProcess.sealantWorkspaceId,
        agentProcess.sessionId,
        agentProcess.id,
      );
    });

    /**
     * A join, a turn or any other start in an executor marked to retire (decision 14): while
     * `retiring`, refused for everyone; while `marked`, for anyone but its launcher. With the
     * flag off, nothing is read.
     */
    const retirementRefusalFor = (
      workspaceId: SealantWorkspaceId | null,
      actor: string | null,
    ): Effect.Effect<string | null> =>
      capture === null || harnessLayoutConfig.flag !== "person" || workspaceId === null
        ? Effect.succeed(null)
        : executorRetirements.retirementOf(workspaceId).pipe(
            Effect.map((retirement) => {
              if (retirement === null) return null;
              if (retirement.state === "retiring") return RETIRING_REFUSAL;
              return actor !== null && actor !== retirement.launcher
                ? retirementRefusalOf(retirement.preRelease)
                : null;
            }),
          );

    /** Turns being queued, by session: a check sees one between the refusal read and the queue. */
    const turnsBeingQueued = new Map<string, number>();

    /** Shared executors spend their launcher's login, including sessions that joined them. */
    const requireSharedLoginHolder = (
      session: Session,
      actor: string,
    ): Effect.Effect<void, RollbackRefusedError> =>
      Effect.gen(function* () {
        if (
          capture !== null &&
          (yield* executorLayoutOf(session, session.sealantWorkspaceId)) === "person"
        )
          return;
        const executor =
          session.sealantWorkspaceId === null
            ? null
            : yield* sessions.executorSessionOf(session.sealantWorkspaceId).pipe(Effect.orDie);
        const holder =
          session.sealantWorkspaceId === null ? session.ownerUserId : executor?.ownerUserId;
        const held = yield* Effect.gen(function* () {
          if (capture === null || session.sealantWorkspaceId === null) return true;
          if (executor === null || executor.sealantWorkspaceId !== session.sealantWorkspaceId)
            return false;
          const lease = yield* capture.chains.leaseOf(sessionRootOf(session));
          const launch = yield* sessions.executorLaunchOf(executor.id);
          return (
            lease !== null &&
            lease.live &&
            lease.executorId === executor.id &&
            launch !== null &&
            launch.workspaceId === session.sealantWorkspaceId &&
            lease.launchId === launch.launchId
          );
        });
        if (holder !== actor || !held)
          return yield* rollbackRefused(
            "login_required",
            "Only this shared workspace's verified login holder can prepare or use its retained replacement. Nothing was sent.",
          );
      });

    const requireReplacementSender = (
      session: Session,
      actor: string | null,
    ): Effect.Effect<void, RollbackRefusedError> =>
      Effect.gen(function* () {
        const binding = yield* history.nativeBinding?.(session.id) ?? Effect.succeed(null);
        if (binding === null) return;
        if (actor === null)
          return yield* rollbackRefused(
            "login_required",
            "A retained replacement requires an identified sender's own login.",
          );
        if (
          binding.location === "holderHome" &&
          capture !== null &&
          (yield* executorLayoutOf(session, session.sealantWorkspaceId)) === "person"
        )
          return yield* rollbackRefused(
            "authority_uncertain",
            "This retained replacement belongs to its shared login home. Its executor placement has changed; recovery is required.",
          );
        yield* requireSharedLoginHolder(session, actor);
      });

    return ExecutorLayouts.of({
      layoutSteps,
      conversationSteps,
      executorLayoutOf,
      conversationPlaceFor,
      bindConversationProcess,
      retirementRefusalFor,
      turnsBeingQueued,
      requireSharedLoginHolder,
      requireReplacementSender,
    });
  });
  static readonly layerNoDeps: Layer.Layer<
    ExecutorLayouts,
    never,
    | SessionPrincipals
    | SealantPlatformServices
    | ExecutorIdentity
    | SessionChannelTokensRepo
    | UserAgentLoginsRepo
    | ExecutorPickups
    | PersonLayoutPlatform
    | HarnessLayoutConfig
    | OrganizationMembersRepo
    | ExecutorRetirementsRepo
    | HarnessLayoutsRepo
    | SharedConversationsRepo
    | LinuxIdentitiesRepo
    | SessionHistoryRepo
    | SessionExecutorsRepo
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    ExecutorLayouts,
    never,
    | WorktreesRepo
    | SessionScopeRegistry
    | DeploymentConfig
    | OrganizationSettingsRepo
    | CaptureRuntime
    | NetworkConfig
    | SealantPlatformServices
    | SessionChannelTokensRepo
    | UserAgentLoginsRepo
    | UserGitAuthorRepo
    | PersonLayoutPlatform
    | HarnessLayoutConfig
    | OrganizationMembersRepo
    | ExecutorRetirementsRepo
    | HarnessLayoutsRepo
    | SharedConversationsRepo
    | LinuxIdentitiesRepo
    | SessionHistoryRepo
    | SessionExecutorsRepo
    | SessionCaptureDrainsRepo
    | SessionExecutorEvidenceRepo
    | SessionListsRepo
    | SessionsRepo
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(
      Layer.provide(
        Layer.mergeAll(SessionPrincipals.layer, ExecutorIdentity.layer, ExecutorPickups.layer),
      ),
    ),
  );
}
