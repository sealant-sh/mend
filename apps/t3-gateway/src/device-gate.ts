import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";

import { MendDeviceRefused, type MendClient } from "./mend-client.ts";

/**
 * The one way a person's hub, their sockets and their asset reads reach Mend with a device token. Every call that
 * carries a token goes through `gateDeviceCalls`: when Mend answers 401 (`MendDeviceRefused`: the
 * device was revoked or its person deactivated), the token is refused, which closes its sockets
 * and revokes its bearers, whatever path made the call. A 403 is not a revocation in Mend: it is
 * `SessionNotSteerable` (the person may not steer that session) and stays the command's refusal.
 *
 * `GatedMend` is nominal (a private field), and only `gateDeviceCalls` builds one, so a hub cannot
 * be handed Mend's raw client.
 */

/** Mend's client minus pairing, which carries no device token. */
export type DeviceCalls = Omit<MendClient["Service"], "claimPairing">;

class GatedMendClient {
  readonly #gated = true;
  readonly checkDevice: DeviceCalls["checkDevice"];
  readonly connectedAccounts: DeviceCalls["connectedAccounts"];
  readonly settleSettings: DeviceCalls["settleSettings"];
  readonly disconnectAccount: DeviceCalls["disconnectAccount"];
  readonly listHarnessModels: DeviceCalls["listHarnessModels"];
  readonly adoptProject: DeviceCalls["adoptProject"];
  readonly renameProject: DeviceCalls["renameProject"];
  readonly lookupRepository: DeviceCalls["lookupRepository"];
  readonly createProject: DeviceCalls["createProject"];
  readonly ensureScratchProject: DeviceCalls["ensureScratchProject"];
  readonly listProjects: DeviceCalls["listProjects"];
  readonly projectDetail: DeviceCalls["projectDetail"];
  readonly listMcpApps: DeviceCalls["listMcpApps"];
  readonly mcpAppSnapshot: DeviceCalls["mcpAppSnapshot"];
  readonly mcpAppToolInfo: DeviceCalls["mcpAppToolInfo"];
  readonly mcpAppCallTool: DeviceCalls["mcpAppCallTool"];
  readonly mcpAppReadResource: DeviceCalls["mcpAppReadResource"];
  readonly mcpAppUpdateContext: DeviceCalls["mcpAppUpdateContext"];
  readonly nativeHistory: DeviceCalls["nativeHistory"];
  readonly mergeBack: DeviceCalls["mergeBack"];
  readonly rollbackSession: DeviceCalls["rollbackSession"];
  readonly forkSession: DeviceCalls["forkSession"];
  readonly listTurns: DeviceCalls["listTurns"];
  readonly listItems: DeviceCalls["listItems"];
  readonly listRequests: DeviceCalls["listRequests"];
  readonly sessionDetail: DeviceCalls["sessionDetail"];
  readonly listActiveSessions: DeviceCalls["listActiveSessions"];
  readonly endBackgroundWork: DeviceCalls["endBackgroundWork"];
  readonly conversationWait: DeviceCalls["conversationWait"];
  readonly workspaceRetirement: DeviceCalls["workspaceRetirement"];
  readonly changeDiff: DeviceCalls["changeDiff"];
  readonly projectBranches: DeviceCalls["projectBranches"];
  readonly refreshProject: DeviceCalls["refreshProject"];
  readonly listWorktrees: DeviceCalls["listWorktrees"];
  readonly worktreeBranches: DeviceCalls["worktreeBranches"];
  readonly changeWorktreeBranch: DeviceCalls["changeWorktreeBranch"];
  readonly commitWorktree: DeviceCalls["commitWorktree"];
  readonly pullWorktree: DeviceCalls["pullWorktree"];
  readonly worktreeGitStatus: DeviceCalls["worktreeGitStatus"];
  readonly removeWorktree: DeviceCalls["removeWorktree"];
  readonly removeProject: DeviceCalls["removeProject"];
  readonly projectContents: DeviceCalls["projectContents"];
  readonly openProjectRawFile: DeviceCalls["openProjectRawFile"];
  readonly projectFiles: DeviceCalls["projectFiles"];
  readonly listSkills: DeviceCalls["listSkills"];
  readonly projectSkills: DeviceCalls["projectSkills"];
  readonly changeStats: DeviceCalls["changeStats"];
  readonly changeTour: DeviceCalls["changeTour"];
  readonly changePasses: DeviceCalls["changePasses"];
  readonly composeChangeTour: DeviceCalls["composeChangeTour"];
  readonly pullRequestIdentity: DeviceCalls["pullRequestIdentity"];
  readonly pullRequestList: DeviceCalls["pullRequestList"];
  readonly pullRequestDetail: DeviceCalls["pullRequestDetail"];
  readonly changeLandings: DeviceCalls["changeLandings"];
  readonly land: DeviceCalls["land"];
  readonly pullRequestMergeAccess: DeviceCalls["pullRequestMergeAccess"];
  readonly mergePullRequest: DeviceCalls["mergePullRequest"];
  readonly refreshLanding: DeviceCalls["refreshLanding"];
  readonly worktreeCheckpoints: DeviceCalls["worktreeCheckpoints"];
  readonly worktreeDiff: DeviceCalls["worktreeDiff"];
  readonly worktreeContents: DeviceCalls["worktreeContents"];
  readonly writeWorktreeFile: DeviceCalls["writeWorktreeFile"];
  readonly openRawFile: DeviceCalls["openRawFile"];
  readonly openProofMedia: DeviceCalls["openProofMedia"];
  readonly pageFrame: DeviceCalls["pageFrame"];
  readonly openPage: DeviceCalls["openPage"];
  readonly createSession: DeviceCalls["createSession"];
  readonly createWorktree: DeviceCalls["createWorktree"];
  readonly joinWorktree: DeviceCalls["joinWorktree"];
  readonly findLocalWorktree: DeviceCalls["findLocalWorktree"];
  readonly startLocalWorktree: DeviceCalls["startLocalWorktree"];
  readonly labelSession: DeviceCalls["labelSession"];
  readonly stopSession: DeviceCalls["stopSession"];
  readonly removeSession: DeviceCalls["removeSession"];
  readonly pasteImage: DeviceCalls["pasteImage"];
  readonly openShell: DeviceCalls["openShell"];
  readonly stopShell: DeviceCalls["stopShell"];
  readonly ttyTicket: DeviceCalls["ttyTicket"];
  readonly submitTurn: DeviceCalls["submitTurn"];
  readonly launchProtocol: DeviceCalls["launchProtocol"];
  readonly steerTurn: DeviceCalls["steerTurn"];
  readonly interruptTurn: DeviceCalls["interruptTurn"];
  readonly respondRequest: DeviceCalls["respondRequest"];
  readonly events: DeviceCalls["events"];
  readonly conversation: DeviceCalls["conversation"];

  constructor(calls: DeviceCalls) {
    this.checkDevice = calls.checkDevice;
    this.connectedAccounts = calls.connectedAccounts;
    this.settleSettings = calls.settleSettings;
    this.disconnectAccount = calls.disconnectAccount;
    this.listHarnessModels = calls.listHarnessModels;
    this.adoptProject = calls.adoptProject;
    this.renameProject = calls.renameProject;
    this.lookupRepository = calls.lookupRepository;
    this.createProject = calls.createProject;
    this.ensureScratchProject = calls.ensureScratchProject;
    this.listProjects = calls.listProjects;
    this.projectDetail = calls.projectDetail;
    this.listMcpApps = calls.listMcpApps;
    this.mcpAppSnapshot = calls.mcpAppSnapshot;
    this.mcpAppToolInfo = calls.mcpAppToolInfo;
    this.mcpAppCallTool = calls.mcpAppCallTool;
    this.mcpAppReadResource = calls.mcpAppReadResource;
    this.mcpAppUpdateContext = calls.mcpAppUpdateContext;
    this.nativeHistory = calls.nativeHistory;
    this.mergeBack = calls.mergeBack;
    this.rollbackSession = calls.rollbackSession;
    this.forkSession = calls.forkSession;
    this.listTurns = calls.listTurns;
    this.listItems = calls.listItems;
    this.listRequests = calls.listRequests;
    this.sessionDetail = calls.sessionDetail;
    this.listActiveSessions = calls.listActiveSessions;
    this.conversationWait = calls.conversationWait;
    this.endBackgroundWork = calls.endBackgroundWork;
    this.workspaceRetirement = calls.workspaceRetirement;
    this.changeDiff = calls.changeDiff;
    this.projectBranches = calls.projectBranches;
    this.refreshProject = calls.refreshProject;
    this.listWorktrees = calls.listWorktrees;
    this.worktreeBranches = calls.worktreeBranches;
    this.changeWorktreeBranch = calls.changeWorktreeBranch;
    this.commitWorktree = calls.commitWorktree;
    this.pullWorktree = calls.pullWorktree;
    this.worktreeGitStatus = calls.worktreeGitStatus;
    this.removeWorktree = calls.removeWorktree;
    this.removeProject = calls.removeProject;
    this.projectContents = calls.projectContents;
    this.openProjectRawFile = calls.openProjectRawFile;
    this.projectFiles = calls.projectFiles;
    this.listSkills = calls.listSkills;
    this.projectSkills = calls.projectSkills;
    this.changeStats = calls.changeStats;
    this.changeTour = calls.changeTour;
    this.changePasses = calls.changePasses;
    this.composeChangeTour = calls.composeChangeTour;
    this.pullRequestIdentity = calls.pullRequestIdentity;
    this.pullRequestList = calls.pullRequestList;
    this.pullRequestDetail = calls.pullRequestDetail;
    this.changeLandings = calls.changeLandings;
    this.land = calls.land;
    this.pullRequestMergeAccess = calls.pullRequestMergeAccess;
    this.mergePullRequest = calls.mergePullRequest;
    this.refreshLanding = calls.refreshLanding;
    this.worktreeCheckpoints = calls.worktreeCheckpoints;
    this.worktreeDiff = calls.worktreeDiff;
    this.worktreeContents = calls.worktreeContents;
    this.writeWorktreeFile = calls.writeWorktreeFile;
    this.openRawFile = calls.openRawFile;
    this.openProofMedia = calls.openProofMedia;
    this.pageFrame = calls.pageFrame;
    this.openPage = calls.openPage;
    this.createSession = calls.createSession;
    this.createWorktree = calls.createWorktree;
    this.joinWorktree = calls.joinWorktree;
    this.findLocalWorktree = calls.findLocalWorktree;
    this.startLocalWorktree = calls.startLocalWorktree;
    this.labelSession = calls.labelSession;
    this.stopSession = calls.stopSession;
    this.removeSession = calls.removeSession;
    this.pasteImage = calls.pasteImage;
    this.openShell = calls.openShell;
    this.stopShell = calls.stopShell;
    this.ttyTicket = calls.ttyTicket;
    this.submitTurn = calls.submitTurn;
    this.launchProtocol = calls.launchProtocol;
    this.steerTurn = calls.steerTurn;
    this.interruptTurn = calls.interruptTurn;
    this.respondRequest = calls.respondRequest;
    this.events = calls.events;
    this.conversation = calls.conversation;
  }

  /** Whether this client came through the gate; always true, for tests. */
  get gated(): boolean {
    return this.#gated;
  }
}

export type GatedMend = GatedMendClient;

/** Wraps every token-carrying call of Mend's client so a refused token is reported once seen. */
export const gateDeviceCalls = (
  mend: MendClient["Service"],
  onRefused: (token: string) => Effect.Effect<void>,
): GatedMend => {
  const guard = <A, E, R>(token: string, call: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    call.pipe(
      Effect.tapError((error) =>
        error instanceof MendDeviceRefused ? onRefused(token) : Effect.void,
      ),
    );

  return new GatedMendClient({
    checkDevice: (token) =>
      mend
        .checkDevice(token)
        .pipe(Effect.tap((verdict) => (verdict === "refused" ? onRefused(token) : Effect.void))),
    connectedAccounts: (token) => guard(token, mend.connectedAccounts(token)),
    settleSettings: (token) => guard(token, mend.settleSettings(token)),
    disconnectAccount: (token, id) => guard(token, mend.disconnectAccount(token, id)),
    listHarnessModels: (token) => guard(token, mend.listHarnessModels(token)),
    adoptProject: (token, name, source) => guard(token, mend.adoptProject(token, name, source)),
    renameProject: (token, id, name) => guard(token, mend.renameProject(token, id, name)),
    lookupRepository: (token, repository) => guard(token, mend.lookupRepository(token, repository)),
    createProject: (token, name) => guard(token, mend.createProject(token, name)),
    ensureScratchProject: (token) => guard(token, mend.ensureScratchProject(token)),
    listProjects: (token) => guard(token, mend.listProjects(token)),
    projectDetail: (token, projectId) => guard(token, mend.projectDetail(token, projectId)),
    listMcpApps: (token, sessionId) => guard(token, mend.listMcpApps(token, sessionId)),
    mcpAppSnapshot: (token, target) => guard(token, mend.mcpAppSnapshot(token, target)),
    mcpAppToolInfo: (token, target, name) => guard(token, mend.mcpAppToolInfo(token, target, name)),
    mcpAppCallTool: (token, target, input) =>
      guard(token, mend.mcpAppCallTool(token, target, input)),
    mcpAppReadResource: (token, target, uri) =>
      guard(token, mend.mcpAppReadResource(token, target, uri)),
    mcpAppUpdateContext: (token, target, input) =>
      guard(token, mend.mcpAppUpdateContext(token, target, input)),
    nativeHistory: (token, sessionId) => guard(token, mend.nativeHistory(token, sessionId)),
    mergeBack: (token, sessionId, input) => guard(token, mend.mergeBack(token, sessionId, input)),
    rollbackSession: (token, sessionId, input) =>
      guard(token, mend.rollbackSession(token, sessionId, input)),
    forkSession: (token, sessionId, input) =>
      guard(token, mend.forkSession(token, sessionId, input)),
    listTurns: (token, sessionId) => guard(token, mend.listTurns(token, sessionId)),
    listItems: (token, sessionId, after, limit) =>
      guard(token, mend.listItems(token, sessionId, after, limit)),
    listRequests: (token, sessionId) => guard(token, mend.listRequests(token, sessionId)),
    sessionDetail: (token, sessionId) => guard(token, mend.sessionDetail(token, sessionId)),
    listActiveSessions: (token) => guard(token, mend.listActiveSessions(token)),
    endBackgroundWork: (token, sessionId, work) =>
      guard(token, mend.endBackgroundWork(token, sessionId, work)),
    conversationWait: (token, sessionId) => guard(token, mend.conversationWait(token, sessionId)),
    workspaceRetirement: (token, sessionId) =>
      guard(token, mend.workspaceRetirement(token, sessionId)),
    changeDiff: (token, changeId) => guard(token, mend.changeDiff(token, changeId)),
    projectBranches: (token, projectId) => guard(token, mend.projectBranches(token, projectId)),
    refreshProject: (token, projectId) => guard(token, mend.refreshProject(token, projectId)),
    listWorktrees: (token, projectId) => guard(token, mend.listWorktrees(token, projectId)),
    worktreeBranches: (token, id) => guard(token, mend.worktreeBranches(token, id)),
    changeWorktreeBranch: (token, id, action) =>
      guard(token, mend.changeWorktreeBranch(token, id, action)),
    commitWorktree: (token, id, input) => guard(token, mend.commitWorktree(token, id, input)),
    pullWorktree: (token, id) => guard(token, mend.pullWorktree(token, id)),
    worktreeGitStatus: (token, id) => guard(token, mend.worktreeGitStatus(token, id)),
    removeWorktree: (token, worktreeId) => guard(token, mend.removeWorktree(token, worktreeId)),
    removeProject: (token, projectId) => guard(token, mend.removeProject(token, projectId)),
    changeStats: (token, changeId) => guard(token, mend.changeStats(token, changeId)),
    changeTour: (token, changeId) => guard(token, mend.changeTour(token, changeId)),
    changePasses: (token, changeId) => guard(token, mend.changePasses(token, changeId)),
    composeChangeTour: (token, changeId) => guard(token, mend.composeChangeTour(token, changeId)),
    pullRequestIdentity: (token) => guard(token, mend.pullRequestIdentity(token)),
    pullRequestList: (token, projectId, input) =>
      guard(token, mend.pullRequestList(token, projectId, input)),
    pullRequestDetail: (token, projectId, repository, number) =>
      guard(token, mend.pullRequestDetail(token, projectId, repository, number)),
    changeLandings: (token, changeId) => guard(token, mend.changeLandings(token, changeId)),
    land: (token, sessionId, input) => guard(token, mend.land(token, sessionId, input)),
    pullRequestMergeAccess: (token, projectId, repository, number) =>
      guard(token, mend.pullRequestMergeAccess(token, projectId, repository, number)),
    mergePullRequest: (token, projectId, number, input) =>
      guard(token, mend.mergePullRequest(token, projectId, number, input)),
    refreshLanding: (token, landingId) => guard(token, mend.refreshLanding(token, landingId)),
    worktreeCheckpoints: (token, worktreeId) =>
      guard(token, mend.worktreeCheckpoints(token, worktreeId)),
    worktreeDiff: (token, worktreeId, range) =>
      guard(token, mend.worktreeDiff(token, worktreeId, range)),
    worktreeContents: (token, worktreeId, question) =>
      guard(token, mend.worktreeContents(token, worktreeId, question)),
    writeWorktreeFile: (token, worktreeId, input) =>
      guard(token, mend.writeWorktreeFile(token, worktreeId, input)),
    openRawFile: (token, worktreeId, input) =>
      guard(Redacted.value(token), mend.openRawFile(token, worktreeId, input)),
    openProofMedia: (token, artifactId, input) =>
      guard(Redacted.value(token), mend.openProofMedia(token, artifactId, input)),
    pageFrame: (token, pageId) => guard(Redacted.value(token), mend.pageFrame(token, pageId)),
    openPage: (token, pageId) => guard(Redacted.value(token), mend.openPage(token, pageId)),
    projectFiles: (token, projectId, sessionId, after) =>
      guard(token, mend.projectFiles(token, projectId, sessionId, after)),
    projectContents: (token, id, question) =>
      guard(token, mend.projectContents(token, id, question)),
    openProjectRawFile: (token, id, request) =>
      guard(Redacted.value(token), mend.openProjectRawFile(token, id, request)),
    listSkills: (token) => guard(token, mend.listSkills(token)),
    projectSkills: (token, projectId) => guard(token, mend.projectSkills(token, projectId)),
    submitTurn: (token, sessionId, input, selection, receipt) =>
      guard(token, mend.submitTurn(token, sessionId, input, selection, receipt)),
    createSession: (token, projectId, input) =>
      guard(token, mend.createSession(token, projectId, input)),
    createWorktree: (token, projectId, input) =>
      guard(token, mend.createWorktree(token, projectId, input)),
    joinWorktree: (token, worktreeId, input) =>
      guard(token, mend.joinWorktree(token, worktreeId, input)),
    findLocalWorktree: (token, projectId) => guard(token, mend.findLocalWorktree(token, projectId)),
    startLocalWorktree: (token, projectId) =>
      guard(token, mend.startLocalWorktree(token, projectId)),
    labelSession: (token, sessionId, label) =>
      guard(token, mend.labelSession(token, sessionId, label)),
    stopSession: (token, sessionId) => guard(token, mend.stopSession(token, sessionId)),
    removeSession: (token, sessionId) => guard(token, mend.removeSession(token, sessionId)),
    pasteImage: (token, sessionId, bytes) => guard(token, mend.pasteImage(token, sessionId, bytes)),
    openShell: (token, sessionId) => guard(token, mend.openShell(token, sessionId)),
    stopShell: (token, processId) => guard(token, mend.stopShell(token, processId)),
    ttyTicket: (token, processId) => guard(token, mend.ttyTicket(token, processId)),
    launchProtocol: (token, sessionId, prompt, options) =>
      guard(token, mend.launchProtocol(token, sessionId, prompt, options)),
    steerTurn: (token, turnId, input) => guard(token, mend.steerTurn(token, turnId, input)),
    interruptTurn: (token, turnId) => guard(token, mend.interruptTurn(token, turnId)),
    respondRequest: (token, requestId, response) =>
      guard(token, mend.respondRequest(token, requestId, response)),
    events: (token) =>
      mend
        .events(token)
        .pipe(
          Stream.tapError((error) =>
            error instanceof MendDeviceRefused ? onRefused(token) : Effect.void,
          ),
        ),
    conversation: (token, sessionId) =>
      mend
        .conversation(token, sessionId)
        .pipe(
          Stream.tapError((error) =>
            error instanceof MendDeviceRefused ? onRefused(token) : Effect.void,
          ),
        ),
  });
};
