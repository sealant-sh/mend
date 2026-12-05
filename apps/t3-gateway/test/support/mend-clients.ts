import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { MendAccounts } from "../../src/mend-accounts.ts";
import { MendChanges } from "../../src/mend-changes.ts";
import type { MendClientPieces, MendClients, MendClientShape } from "../../src/mend-clients.ts";
import { MendMcpAppsClient } from "../../src/mend-mcp-apps.ts";
import { MendProjects } from "../../src/mend-projects.ts";
import { MendSessions } from "../../src/mend-sessions.ts";
import { MendTurns } from "../../src/mend-turns.ts";
import { MendWorktrees } from "../../src/mend-worktrees.ts";

/** The verbs each Mend client carries: what splits one test Mend into its clients. */
const VERBS = {
  Accounts: [
    "claimPairing",
    "checkDevice",
    "connectedAccounts",
    "settleSettings",
    "disconnectAccount",
    "listHarnessModels",
  ],
  Projects: [
    "adoptProject",
    "renameProject",
    "lookupRepository",
    "createProject",
    "ensureScratchProject",
    "listProjects",
    "projectDetail",
    "projectBranches",
    "refreshProject",
    "removeProject",
    "projectFiles",
    "listSkills",
    "projectSkills",
    "projectContents",
    "openProjectRawFile",
  ],
  Sessions: [
    "nativeHistory",
    "mergeBack",
    "rollbackSession",
    "forkSession",
    "listTurns",
    "listItems",
    "listRequests",
    "sessionDetail",
    "listActiveSessions",
    "endBackgroundWork",
    "conversationWait",
    "workspaceRetirement",
    "createSession",
    "labelSession",
    "stopSession",
    "removeSession",
    "events",
    "conversation",
  ],
  Turns: [
    "pasteImage",
    "openShell",
    "stopShell",
    "ttyTicket",
    "submitTurn",
    "launchProtocol",
    "steerTurn",
    "interruptTurn",
    "respondRequest",
  ],
  Worktrees: [
    "listWorktrees",
    "worktreeBranches",
    "changeWorktreeBranch",
    "pullWorktree",
    "commitWorktree",
    "worktreeGitStatus",
    "removeWorktree",
    "worktreeCheckpoints",
    "worktreeDiff",
    "openRawFile",
    "worktreeContents",
    "writeWorktreeFile",
    "createWorktree",
    "joinWorktree",
    "findLocalWorktree",
    "startLocalWorktree",
  ],
  Changes: [
    "openProofMedia",
    "pageFrame",
    "openPage",
    "changeStats",
    "changeDiff",
    "changeTour",
    "changePasses",
    "composeChangeTour",
    "pullRequestIdentity",
    "pullRequestList",
    "pullRequestDetail",
    "changeLandings",
    "land",
    "pullRequestMergeAccess",
    "mergePullRequest",
    "refreshLanding",
  ],
  McpApps: [
    "listMcpApps",
    "mcpAppSnapshot",
    "mcpAppToolInfo",
    "mcpAppCallTool",
    "mcpAppReadResource",
    "mcpAppUpdateContext",
  ],
} as const;

const only = (verbs: ReadonlyArray<string>, partial: Partial<MendClientShape>) =>
  Object.fromEntries(Object.entries(partial).filter(([verb]) => verbs.includes(verb)));

/** Every Mend client from one test Mend. */
export const mendClientLayerOf = (mend: MendClientShape): Layer.Layer<MendClients> =>
  Layer.mergeAll(
    Layer.succeed(MendAccounts, mend),
    Layer.succeed(MendProjects, mend),
    Layer.succeed(MendSessions, mend),
    Layer.succeed(MendTurns, mend),
    Layer.succeed(MendWorktrees, mend),
    Layer.succeed(MendChanges, mend),
    Layer.succeed(MendMcpAppsClient, mend),
  );

/** Every Mend client mocked from the verbs a test writes; any other verb dies when called. */
export const mendClientMock = (partial: Partial<MendClientShape>): Layer.Layer<MendClients> =>
  Layer.mergeAll(
    Layer.mock(MendAccounts, only(VERBS.Accounts, partial)),
    Layer.mock(MendProjects, only(VERBS.Projects, partial)),
    Layer.mock(MendSessions, only(VERBS.Sessions, partial)),
    Layer.mock(MendTurns, only(VERBS.Turns, partial)),
    Layer.mock(MendWorktrees, only(VERBS.Worktrees, partial)),
    Layer.mock(MendChanges, only(VERBS.Changes, partial)),
    Layer.mock(MendMcpAppsClient, only(VERBS.McpApps, partial)),
  );

/** The Mend clients in context, read back as one object. */
export const mendClient: Effect.Effect<MendClientShape, never, MendClients> = Effect.gen(
  function* () {
    return {
      ...(yield* MendAccounts),
      ...(yield* MendProjects),
      ...(yield* MendSessions),
      ...(yield* MendTurns),
      ...(yield* MendWorktrees),
      ...(yield* MendChanges),
      ...(yield* MendMcpAppsClient),
    };
  },
);

/** Every Mend client from one effect that builds a test Mend (often over `mendClient`). */
export const mendClientFrom = <E, R>(
  mend: Effect.Effect<MendClientShape, E, R>,
): Layer.Layer<MendClients, E, R> => Layer.unwrap(Effect.map(mend, mendClientLayerOf));

/** One test Mend as the device gate takes it: every client by its name, all the same object. */
export const mendPiecesOf = (mend: MendClientShape): MendClientPieces => ({
  accounts: mend,
  projects: mend,
  sessions: mend,
  turns: mend,
  worktrees: mend,
  changes: mend,
  mcpApps: mend,
});
