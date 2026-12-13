import {
  ConversationTurnsRepo,
  HarnessLayoutsRepo,
  LinuxIdentitiesRepo,
  OrganizationMembersRepo,
  ProjectsRepo,
  SessionHistoryRepo,
  SessionRunsRepo,
  SessionsRepo,
  SharedConversationsRepo,
  harnessLayoutReposMemory,
  makeHarnessLayoutsMemoryState,
} from "@mend/db";
import {
  AgentTurnId,
  ProjectId,
  SealantWorkspaceId,
  SequenceNumber,
  SessionId,
  SessionProcessId,
  Sha,
  WorktreeId,
} from "@mend/domain";
import { AgentTurn, Session, SessionProcess } from "@mend/domain/workbench";
import { PublicOrigin, makeWindowLimiter } from "@mend/network";
import { PersonLayoutPlatform, type PersonLoginTokenState } from "@mend/sealant";
import { it } from "@mend/test-ci/effect-vitest";
import { Effect, Layer } from "effect";
import { describe, expect } from "vitest";

import { makeEndOwnership } from "../src/end-ownership.ts";
import { ExecutorIdentity } from "../src/engine/capture/executor-identity.ts";
import { ConversationWaits } from "../src/engine/conversation-state/conversation-waits.ts";
import { PastedImages } from "../src/engine/conversation-state/pasted-images.ts";
import { SteeringRefusals } from "../src/engine/conversation-state/steering-refusals.ts";
import { TurnBoundaries } from "../src/engine/conversation-state/turn-boundaries.ts";
import { SessionReconciles } from "../src/engine/drains/session-reconciles.ts";
import { Checkpoints } from "../src/engine/executors/checkpoints.ts";
import { ExecutorEnds } from "../src/engine/executors/executor-ends.ts";
import { ExecutorLayouts } from "../src/engine/executors/layouts.ts";
import { ConversationHandOvers } from "../src/engine/launches/conversation-hand-overs.ts";
import { HandOvers } from "../src/engine/launches/hand-over.ts";
import { LaunchHooksLink } from "../src/engine/launches/hooks-link.ts";
import { SessionPrincipals } from "../src/engine/principals.ts";
import { ConversationStarts } from "../src/engine/provisioning/conversation-start.ts";
import { SessionAgentAccess } from "../src/engine/workspace-services/session-agent-access.ts";
import { TerminalTurns } from "../src/engine/workspace-services/terminal-turns.ts";
import { makeHarnessLayoutSteps } from "../src/harness-layout-steps.ts";

const OWNER = "user-owner";
const sessionId = SessionId.make("session-agy-refresh");
const workspaceId = SealantWorkspaceId.make("ws-agy-refresh");

const makeSession = () =>
  new Session({
    id: sessionId,
    projectId: ProjectId.make("proj-1"),
    worktreeId: WorktreeId.make("wt-1"),
    harness: "antigravity",
    providerSessionId: "agy-conv-1",
    label: null,
    worktree: "/workspace/repo",
    branch: "main",
    baseSha: Sha.make("1111111111111111111111111111111111111111"),
    baseRef: "main",
    contextSnapshotId: null,
    referenceMounts: [],
    extraMounts: [],
    sealantRunId: null,
    sealantWorkspaceId: workspaceId,
    sealantSessionId: null,
    workspaceExpiresAt: null,
    workspaceTtlRenewedAt: null,
    workspaceTtlRenewalFailedAt: null,
    workspaceTtlRenewalError: null,
    workspaceImage: null,
    dotfiles: null,
    ownerUserId: OWNER,
    hasTranscript: null,
    status: "running",
    mode: "conversation",
    summary: null,
    lastSeenSequence: SequenceNumber.make(0n),
    recordHistoryComplete: true,
    startedAt: new Date("2026-12-13T14:00:00.000Z"),
    settledAt: null,
    createdAt: new Date("2026-12-13T14:00:00.000Z"),
    updatedAt: new Date("2026-12-13T14:00:00.000Z"),
  });

const makeProcess = (id: string, createdAt: Date, runsAs: string | null) =>
  new SessionProcess({
    id: SessionProcessId.make(id),
    sessionId,
    sealantWorkspaceId: workspaceId,
    sealantSessionId: `pty-${id}`,
    sealantRunId: null,
    launchCorrelationId: null,
    serviceId: null,
    attemptOrdinal: null,
    kind: "agent-protocol",
    harness: "antigravity",
    providerSessionId: "agy-conv-1",
    protocolOptions: null,
    label: "antigravity",
    argv: ["agy", "acp", "--stdio"],
    status: "running",
    exitCode: null,
    workspacePort: null,
    protocol: "tcp",
    hostPort: null,
    createdAt,
    exitedAt: null,
    updatedAt: createdAt,
    runsAs,
  });

const makeTurn = (
  id: string,
  status: "queued" | "failed" = "queued",
  error: string | null = null,
) =>
  new AgentTurn({
    id: AgentTurnId.make(id),
    sessionId,
    processId: SessionProcessId.make("proc-1"),
    ordinal: 0,
    author: OWNER,
    input: "hello",
    status,
    providerTurnId: null,
    error,
    usage: null,
    createdAt: new Date("2026-12-13T14:30:00.000Z"),
    startedAt: null,
    endedAt: null,
  });

const harnessFor = (input: {
  readonly tokenState: () => PersonLoginTokenState | null;
  readonly personPossible?: boolean;
}) => {
  const session = makeSession();
  const handOvers: Array<{ readonly processId: string; readonly sender: string }> = [];
  const relogins: Array<string> = [];
  const platformLayer = Layer.mock(PersonLayoutPlatform, {
    dotfilesUser: false,
    withOwnerMap: (options) => options,
    loginTokenState: () => Effect.sync(input.tokenState),
  });
  const orgMembersLayer = Layer.mock(OrganizationMembersRepo, {});
  const layoutRepos = harnessLayoutReposMemory(makeHarnessLayoutsMemoryState());
  const executorLayoutsLayer = Layer.effect(
    ExecutorLayouts,
    Effect.gen(function* () {
      const repo = yield* HarnessLayoutsRepo;
      const identities = yield* LinuxIdentitiesRepo;
      const platform = yield* PersonLayoutPlatform;
      const organizations = yield* OrganizationMembersRepo;
      const layoutSteps = makeHarnessLayoutSteps({
        flag: input.personPossible === false ? "shared" : "person",
        repo,
        identities,
        platform,
        organizations,
        sealant: {
          exec: () => Effect.die("unexpected exec"),
        },
        harnessHome: "/var/lib/mend/harness-home",
        origin: "http://127.0.0.1:4100",
        identityTicket: () => Effect.succeed("ticket"),
        discardTicket: () => {},
        revokePersonToken: () => Effect.void,
        writeTokenTicket: () => Effect.succeed("write-ticket"),
        endWriteToken: () => Effect.void,
        fork: () => Effect.void,
        anyRecorded: input.personPossible ?? true,
      });
      return ExecutorLayouts.of({
        layoutSteps,
        conversationSteps: {
          handOver: () => Effect.die("unexpected handOver"),
          started: () => {},
          release: () => Effect.void,
          forgetExecutor: () => {},
          holderOf: () => null,
          noteHeld: () => {},
        },
        executorLayoutOf: () =>
          Effect.succeed(input.personPossible === false ? "shared" : "person"),
        conversationPlaceFor: () => Effect.succeed(null),
        bindConversationProcess: () => Effect.succeed(undefined),
        retirementRefusalFor: () => Effect.succeed(null),
        turnsBeingQueued: new Map(),
        requireSharedLoginHolder: () => Effect.void,
        requireReplacementSender: () => Effect.void,
      });
    }),
  ).pipe(Layer.provide(Layer.mergeAll(layoutRepos, platformLayer, orgMembersLayer)));
  const layer = HandOvers.layerNoDeps.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(SessionRunsRepo, {}),
        platformLayer,
        Layer.mock(SessionPrincipals, {
          capture: null,
          mendOrigin: PublicOrigin.make("http://127.0.0.1:4100"),
          helperStagedIn: new Set<string>(),
          captureStoreOn: false,
          owned: () => (self) => self,
          ownedSocketApi: (_sessionId, api) => api,
        }),
        Layer.mock(ExecutorIdentity, { executorLaunchIdOf: () => Effect.succeed(null) }),
        Layer.mock(Checkpoints, { refreshChangeHead: () => Effect.void }),
        executorLayoutsLayer,
        Layer.mock(ExecutorEnds, {
          endOwnership: makeEndOwnership<SealantWorkspaceId>({
            enter: () => {},
            leave: () => {},
          }),
          investigatingEnds: new Set<SessionId>(),
          memoryLimitHitOf: () => Effect.succeed(null),
        }),
        Layer.mock(ConversationStarts, { claudePlanFileFor: () => Effect.succeed(undefined) }),
        Layer.mock(SteeringRefusals, {
          OWNERS_PROCESS_ONLY:
            "This conversation's agent started before each turn ran on its sender's login, so only its owner sends turns to it. Its next start takes everyone's turns.",
          STEERED_AFTER_SHARING_OFF: "Shared control was turned off, so this turn was not sent.",
          activeLogins: new Map<string, number>(),
          reloginAfterFailure: (proc) =>
            Effect.sync(() => {
              relogins.push(proc.id);
            }),
          sayForeignReasoning: () => Effect.void,
        }),
        Layer.mock(ConversationWaits, {
          conversationWaits: new Map(),
          recordConversationWait: () => Effect.void,
        }),
        Layer.mock(TurnBoundaries, {
          sealSessionOrigin: () => Effect.void,
          sealTurnBoundary: () => Effect.void,
        }),
        Layer.mock(TerminalTurns, {
          restoreNotesOf: () => Effect.succeed([]),
          terminalClients: new Map<string, number>(),
          returnsPending: new Set<string>(),
          terminalClosedAt: new Map<string, number>(),
          terminalTypedAt: new Map<string, Date>(),
          noOp: (_sid, outcome) => outcome,
          agentWaitChanges: makeWindowLimiter(10, 60_000),
        }),
        Layer.mock(SessionAgentAccess, { launchLoginOfProcess: () => Effect.succeed(OWNER) }),
        Layer.mock(SessionReconciles, {
          reconcileSession: () => Effect.succeed("running" as const),
        }),
        LaunchHooksLink.layer,
        Layer.mock(ConversationHandOvers, {
          handOverConversation: (proc, sender) =>
            Effect.sync(() => {
              handOvers.push({ processId: proc.id, sender });
            }),
        }),
        Layer.mock(PastedImages, { placeKept: () => Effect.void }),
        Layer.mock(OrganizationMembersRepo, {}),
        Layer.mock(SharedConversationsRepo, {
          sharedConversationOf: () => Effect.succeed(null),
        }),
        Layer.mock(SessionHistoryRepo, {
          fork: () => Effect.succeed(null),
          nativeBinding: () => Effect.succeed(null),
        }),
        Layer.mock(SessionsRepo, { byId: () => Effect.succeed(session) }),
        Layer.mock(ConversationTurnsRepo, {}),
        Layer.mock(ProjectsRepo, {}),
      ),
    ),
  );
  return { layer, handOvers, relogins };
};

describe("Antigravity OAuth token refresh hand-over", () => {
  for (const runsAs of [OWNER, null] as const) {
    it.effect(
      `replaces an idle Antigravity process once Sealant bumps its credential revision (${runsAs === null ? "shared" : "person"} layout)`,
      () => {
        let current: PersonLoginTokenState = {
          revision: 4,
          refreshedAt: Date.parse("2026-12-13T14:00:00.000Z"),
          accessExpiresAt: Date.parse("2026-12-13T15:00:00.000Z"),
        };
        const { layer, handOvers } = harnessFor({
          tokenState: () => current,
          personPossible: runsAs !== null,
        });
        const proc = makeProcess("proc-1", new Date("2026-12-13T14:15:00.000Z"), runsAs);
        return Effect.gen(function* () {
          const handOversSvc = yield* HandOvers;
          const hooks = handOversSvc.protocolHooksFor(proc, true);
          const control = hooks.sharedControl;
          expect(control).toBeDefined();

          // Before any refresh: pins baseline revision 4 and sends directly.
          const first = yield* control!.decide(makeTurn("turn-1"));
          expect(first).toEqual({ kind: "send" });

          // Sealant's keep-fresh sweeper refreshes the token and bumps revision -> 5.
          current = {
            revision: 5,
            refreshedAt: Date.parse("2026-12-13T14:40:00.000Z"),
            accessExpiresAt: Date.parse("2026-12-13T15:40:00.000Z"),
          };
          const second = yield* control!.decide(makeTurn("turn-2"));
          expect(second).toEqual({ kind: "hand-over", sender: OWNER, refreshLogin: true });

          yield* control!.handOver(OWNER, AgentTurnId.make("turn-2"), {
            stillQuiescent: Effect.succeed(true),
            endedCrons: 0,
          });
          expect(handOvers).toEqual([{ processId: "proc-1", sender: OWNER }]);
        }).pipe(Effect.scoped, Effect.provide(layer));
      },
    );
  }

  it.effect(
    "detects a refresh that happened while Mend was restarted using lastSyncedAt > process.createdAt",
    () => {
      const state: PersonLoginTokenState = {
        revision: 6,
        refreshedAt: Date.parse("2026-12-13T15:56:00.000Z"),
        accessExpiresAt: Date.parse("2026-12-13T16:55:57.000Z"),
      };
      const { layer } = harnessFor({ tokenState: () => state });
      const rehydrated = makeProcess("proc-old", new Date("2026-12-13T14:39:16.000Z"), OWNER);
      const replacement = makeProcess("proc-new", new Date("2026-12-13T16:16:00.000Z"), OWNER);
      return Effect.gen(function* () {
        const handOversSvc = yield* HandOvers;
        const oldDecision = yield* handOversSvc
          .protocolHooksFor(rehydrated, false)
          .sharedControl!.decide(makeTurn("turn-after-restart"));
        expect(oldDecision).toEqual({ kind: "hand-over", sender: OWNER, refreshLogin: true });

        const newDecision = yield* handOversSvc
          .protocolHooksFor(replacement, true)
          .sharedControl!.decide(makeTurn("turn-on-replacement"));
        expect(newDecision).toEqual({ kind: "send" });
      }).pipe(Effect.scoped, Effect.provide(layer));
    },
  );

  it.effect(
    "marks an Antigravity process stale after an expired-token turn failure so the next turn recycles it",
    () => {
      const unchanged: PersonLoginTokenState = {
        revision: 4,
        refreshedAt: Date.parse("2026-12-13T14:00:00.000Z"),
        accessExpiresAt: Date.parse("2026-12-13T15:00:00.000Z"),
      };
      const { layer } = harnessFor({ tokenState: () => unchanged });
      const proc = makeProcess("proc-1", new Date("2026-12-13T14:15:00.000Z"), OWNER);
      return Effect.gen(function* () {
        const handOversSvc = yield* HandOvers;
        const hooks = handOversSvc.protocolHooksFor(proc, true);
        expect(yield* hooks.sharedControl!.decide(makeTurn("turn-1"))).toEqual({ kind: "send" });

        yield* hooks.onTurnCompleted(
          makeTurn(
            "turn-1",
            "failed",
            'agent executor error: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse": oauth2: token expired and refresh token is not set',
          ),
        );

        expect(yield* hooks.sharedControl!.decide(makeTurn("turn-2"))).toEqual({
          kind: "hand-over",
          sender: OWNER,
          refreshLogin: true,
        });
      }).pipe(Effect.scoped, Effect.provide(layer));
    },
  );
});
