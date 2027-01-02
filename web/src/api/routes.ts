import { request, type Result } from "./client.ts";
import type { AcceptDraft, Accepted, AccountDeleted, AccountDeletion, AccountDeletionDraft, AddressAnswer, AgentModels, AddressCheck, AnswerDraft, AnswerResult, AuditPage, DeletionDraft, DiscardAnswer, DiscardDraft, Done, EnvDraft, ExportDraft, ExportStarted, GitAnswerDraft, GitAnswered, GitLoginDraft, GitLoginList, GitLoginView, InterruptResult, Invitation, InvitationDraft, InvitationList, InvitationLook, Key, KeyDraft, KeyList, LandDraft, Landing, LandingList, LimitDraft, Link, LoginDraft, LoginList, LoginView, MachineChange, MachineChanged, MachineList, MarkDraft, Me, MergeDraft, NetworkDraft, NetworkPolicy, OperatorOrgList, OperatorPeople, OperatorReports, Org, OrgDeleted, OrgDeletion, OrgDeletionDraft, OrgDraft, OrgMade, Project, ProjectDeleted, ProjectDeletion, ProjectDraft, ProjectEnv, ProjectList, PullRequest, PullRequestDraft, PullRequestList, RecoverAnswer, RecoverDraft, ReportsDraft, ReportsView, ResetDraft, RoleDraft, Saves, Session, SessionDetail, SessionDraft, SessionMachines, SessionSummary, SignInDraft, TerminalDraft, TerminalList, TerminalTicket, Turn } from "./generated.ts";

/** The routes this console calls, by their operation ids in the API's document. */

/** `GET /auth/me`: who this browser is signed in as. */
export const me = (signal?: AbortSignal): Promise<Result<Me>> => request("Me", signal === undefined ? {} : { signal });

/** `POST /auth/sign-in`. */
export const signIn = (draft: SignInDraft): Promise<Result<Me>> => request("SignIn", { body: draft });

/** `POST /auth/sign-out`. */
export const signOut = (): Promise<Result<Done>> => request("SignOut");

/** `POST /auth/switch`: this browser's sign-in moves to another of the person's organizations. */
export const switchOrganization = (organization: string): Promise<Result<Done>> => request("SwitchOrg", { body: { organization } });

/** `GET /auth/me/deletion`: what deleting the signed-in person's own account would do, and the confirmation code. */
export const getAccountDeletion = (): Promise<Result<AccountDeletion>> => request("AccountDeletion");

/** `POST /auth/me/deletion`: permanently deletes the signed-in person's own account. */
export const deleteAccount = (draft: AccountDeletionDraft): Promise<Result<AccountDeleted>> => request("DeleteAccount", { body: draft });

/** `POST /invitations/look`: what an invitation's link is for. */
export const lookInvitation = (token: string): Promise<Result<InvitationLook>> => request("LookInvitation", { body: { token } });

/** `POST /invitations/accept`. */
export const acceptInvitation = (draft: AcceptDraft): Promise<Result<Accepted>> => request("AcceptInvitation", { body: draft });

/** `POST /auth/reset`: a new password from a reset link. */
export const useResetLink = (draft: ResetDraft): Promise<Result<Done>> => request("UseReset", { body: draft });

/** `GET /logins`: the person's own logins, never their secrets. */
export const listLogins = (): Promise<Result<LoginList>> => request("ListLogins");

/** `GET /agents/{agent}/models`: the newest list of the agent's models for the caller's own login. */
export const agentModels = (agent: string): Promise<Result<AgentModels>> => request("AgentModels", { id: agent });

/** `POST /logins`: connects a login of the person's own, replacing the one for that agent. */
export const connectLogin = (draft: LoginDraft): Promise<Result<LoginView>> => request("ConnectLogin", { body: draft });

/** `POST /logins/{agent}/remove`. */
export const removeLogin = (agent: "codex" | "claude"): Promise<Result<LoginList>> => request("RemoveLogin", { id: agent });

/** `GET /git-logins`: the person's own Git logins, never their tokens. */
export const listGitLogins = (): Promise<Result<GitLoginList>> => request("ListGitLogins");

/** `POST /git-logins`: a Git login checked with its forge, replacing the one for that host. */
export const connectGitLogin = (draft: GitLoginDraft): Promise<Result<GitLoginView>> => request("ConnectGitLogin", { body: draft });

/** `POST /git-logins/{host}/remove`: answers the Git logins that remain. */
export const removeGitLogin = (host: string): Promise<Result<GitLoginList>> => request("RemoveGitLogin", { id: host });

/** `GET /projects`: the projects the person sees. */
export const listProjects = (): Promise<Result<ProjectList>> => request("ListProjects");

/** `POST /projects`. */
export const createProject = (draft: ProjectDraft): Promise<Result<Project>> => request("CreateProject", { body: draft });

/** `POST /projects/{id}/share`: shared with the organization, or private to its creator. */
export const shareProject = (id: string, shared: boolean): Promise<Result<Done>> => request("ShareProject", { id, body: { shared } });

/** `GET /auth/first-run`: `waiting` while the server waits for its first password, `ready` after. */
export const firstRun = (): Promise<Result<Done>> => request("FirstRun");

/** `POST /org/name`: the organization renamed, by an owner. */
export const renameOrg = (name: string): Promise<Result<Done>> => request("RenameOrg", { body: { name } });

/** `GET /org/deletion`: what deleting the current organization would do, and the confirmation code. */
export const getOrgDeletion = (): Promise<Result<OrgDeletion>> => request("OrgDeletion");

/** `POST /org/deletion`: permanently deletes the current organization, by an owner. */
export const deleteOrg = (draft: OrgDeletionDraft): Promise<Result<OrgDeleted>> => request("DeleteOrg", { body: draft });

/** `POST /projects/{id}/name`: the project's new name, by its creator or an owner who sees it. */
export const renameProject = (id: string, name: string): Promise<Result<Done>> => request("RenameProject", { id, body: { name } });

/** `POST /projects/check-address`: one look at an address before a project is added with it; it changes nothing. */
export const checkAddress = (url: string): Promise<Result<AddressCheck>> => request("CheckAddress", { body: { url } });

/** `POST /projects/{id}/address`: repository `repository` (from 1) at a new address that shares its history. */
export const changeAddress = (id: string, repository: number, url: string): Promise<Result<AddressAnswer>> => request("ChangeAddress", { id, body: { url, repository } });

/** `GET /projects/{id}/deletion`: what deleting the project would do, and the code that confirms it. */
export const getDeletion = (id: string): Promise<Result<ProjectDeletion>> => request("ProjectDeletion", { id });

/** `POST /projects/{id}/deletion`: the project deleted, as the preview with `code` showed it. */
export const deleteProject = (id: string, code: string, discardUnsaved: boolean): Promise<Result<ProjectDeleted>> => request("DeleteProject", { id, body: { code, discard_unsaved: discardUnsaved } });

/** `GET /projects/{id}/network`: the project's network policy, and how far it has reached its running workspaces. */
export const getNetwork = (id: string): Promise<Result<NetworkPolicy>> => request("NetworkPolicy", { id });

/** `POST /projects/{id}/network`: the whole policy, at the revision read; 409 `stale` when another change came first. */
export const setNetwork = (id: string, draft: NetworkDraft): Promise<Result<NetworkPolicy>> => request("SetNetwork", { id, body: draft });

/** `GET /projects/{id}/env`: the project's variables, with their values, and its secrets, never theirs. */
export const getEnv = (id: string): Promise<Result<ProjectEnv>> => request("ProjectEnv", { id });

/** `POST /projects/{id}/env`: changes made together or not at all, at the revision read, under an operation id. */
export const setEnv = (id: string, draft: EnvDraft, operation: string): Promise<Result<ProjectEnv>> => request("SetEnv", { id, body: draft, operation });

/** `POST /sessions`, under operation id `op`: sent again, it makes the one session. */
export const createSession = (draft: SessionDraft, op: string): Promise<Result<Session>> => request("CreateSession", { body: draft, operation: op });

/** `GET /sessions/{id}`: the session itself, read before the session list has it. */
export const getSession = (id: string): Promise<Result<SessionDetail>> => request("GetSession", { id });

/** `POST /sessions/{id}/prompts`, under operation id `op`: sent again, the prompt is queued once. */
export const sendPrompt = (id: string, text: string, op: string, choice: { readonly model?: string; readonly effort?: string } = {}): Promise<Result<Turn>> => request("SendPrompt", { id, body: { text, ...choice }, operation: op });

/** `POST /sessions/{id}/interrupt`: stops the turn that runs, under an operation id (it never stops the next). */
export const interruptTurn = (id: string, op: string): Promise<Result<InterruptResult>> => request("Interrupt", { id, operation: op });

/** `POST /sessions/{id}/answer`: the owner's answer to the agent's request, under an operation id. */
export const answerRequest = (id: string, draft: AnswerDraft, op: string): Promise<Result<AnswerResult>> => request("AnswerRequest", { id, body: draft, operation: op });

/** `POST /projects/{id}/git`: whether the caller's own Git login may be used for the project's repositories. */
export const answerGit = (projectId: string, draft: GitAnswerDraft): Promise<Result<GitAnswered>> => request("AnswerGit", { id: projectId, body: draft });

/** `POST /sessions/{id}/mark`: done, or snoozed until a time, for this person alone. */
export const markSession = (id: string, mark: MarkDraft): Promise<Result<SessionSummary>> => request("MarkSession", { id, body: mark });

/** `POST /sessions/{id}/title`: the session renamed, by its owner alone. */
export const renameSession = (id: string, name: string): Promise<Result<Done>> => request("RenameSession", { id, body: { name } });

/** `POST /sessions/{id}/land`, under operation id `op`: sent again, it is the one landing. */
export const land = (id: string, draft: LandDraft, op: string): Promise<Result<Landing>> => request("Land", { id, body: draft, operation: op });

/** `GET /sessions/{id}/landings`: the session's landings, newest first. */
export const listLandings = (id: string): Promise<Result<LandingList>> => request("Landings", { id });

/** `POST /sessions/{id}/pull-requests`, under operation id `op`: a pull request on GitHub, or a merge request on GitLab, from a landing; sent again, the one asked. */
export const askPullRequest = (id: string, draft: PullRequestDraft, op: string): Promise<Result<PullRequest>> => request("AskPullRequest", { id, body: draft, operation: op });

/** `GET /sessions/{id}/pull-requests`: the session's pull requests; the open ones are read again from their forge when looked at. */
export const listPullRequests = (id: string): Promise<Result<PullRequestList>> => request("PullRequests", { id });

/** `POST /sessions/{id}/pull-requests/merge`, under operation id `op`: the session's owner merges an open pull request, as its head was when they looked. */
export const mergePullRequest = (id: string, draft: MergeDraft, op: string): Promise<Result<PullRequest>> => request("MergePullRequest", { id, body: draft, operation: op });

/** `GET /sessions/{id}/saves`: where the session's saves stand, and the work left on other machines. */
export const listSaves = (id: string): Promise<Result<Saves>> => request("Saves", { id });

/** `POST /sessions/{id}/export`: the work left in `workspace` put on a branch of its own. Each ask is a new export, with a new branch. */
export const exportWork = (id: string, draft: ExportDraft): Promise<Result<ExportStarted>> => request("Export", { id, body: draft });

/** `POST /sessions/{id}/discard`: with no `confirm`, what discarding a workspace's unsaved work loses, and the code to confirm it; with the code, the discard. */
export const discardWork = (id: string, draft: DiscardDraft): Promise<Result<DiscardAnswer>> => request("Discard", { id, body: draft });

/** `POST /sessions/{id}/recover`: with no `confirm`, what going on after a lost save loses, and the code; with the code, the choice. */
export const recoverSaves = (id: string, draft: RecoverDraft): Promise<Result<RecoverAnswer>> => request("Recover", { id, body: draft });

/** `GET /machines`: the machines the person may see, and this server's version. */
export const listMachines = (): Promise<Result<MachineList>> => request("ListMachines");

/** `POST /machines/{id}`: rename, drain, undrain, limit, or forget (with its code) a machine. */
export const changeMachine = (id: string, draft: MachineChange): Promise<Result<MachineChanged>> => request("ChangeMachine", { id, body: draft });

/** `POST /machines/{id}/remove`: drained, its workspaces removed, then cut off. */
export const removeMachine = (id: string): Promise<Result<MachineChanged>> => request("EvictMachine", { id });

/** `GET /sessions/{id}/machines`: where the session runs or would, or why it waits, on the machines the person may use. */
export const sessionMachines = (id: string): Promise<Result<SessionMachines>> => request("SessionMachines", { id });

/** `GET /org`: the organization the person is signed in to, their role, and its members. */
export const getOrg = (): Promise<Result<Org>> => request("GetOrg");

/** `GET /org/invitations`: the organization's invitations, for its owners. */
export const listInvitations = (): Promise<Result<InvitationList>> => request("ListInvitations");

/** `POST /org/invitations`: a single-use link that joins whoever has it, as `role`, for `days`. */
export const createInvitation = (draft: InvitationDraft): Promise<Result<Invitation>> => request("CreateInvitation", { body: draft });

/** `POST /org/invitations/{id}/revoke`: the link opens nothing any more. */
export const revokeInvitation = (id: string): Promise<Result<Done>> => request("RevokeInvitation", { id });

/** `POST /org/members/{id}/role`: a member made an owner, or an owner a member. */
export const changeRole = (id: string, draft: RoleDraft): Promise<Result<Done>> => request("ChangeRole", { id, body: draft });

/** `POST /org/members/{id}/remove`: the person leaves the organization, on an owner's word. */
export const removeMember = (id: string): Promise<Result<Done>> => request("RemoveMember", { id });

/** `POST /org/leave`: the person leaves the organization themselves. */
export const leaveOrg = (): Promise<Result<Done>> => request("Leave");

/** `POST /org/members/{id}/reset`: a one-time link that sets a member's password again, for 24 hours. */
export const resetLink = (id: string): Promise<Result<Link>> => request("ResetLink", { id });

/** `GET /keys`: the person's access keys, in every organization. */
export const listKeys = (): Promise<Result<KeyList>> => request("ListKeys");

/** `POST /keys`: a key for the organization the person acts in, shown once. */
export const createKey = (draft: KeyDraft): Promise<Result<Key>> => request("CreateKey", { body: draft });

/** `POST /keys/{id}/revoke`: the key opens nothing any more; its open streams end within a second. */
export const revokeKey = (id: string): Promise<Result<Done>> => request("RevokeKey", { id });

/** `GET /org/audit?before=`: the organization's log, for its owners, newest first, 200 at a time before row `before` (0: from the newest). */
export const readAudit = (before: number): Promise<Result<AuditPage>> => request("Audit", { query: { before: String(before) } });

/** `GET /operator/organizations`: every organization on the server, with its counts, for its operator. */
export const operatorOrgs = (): Promise<Result<OperatorOrgList>> => request("OperatorOrgs");

/** `POST /operator/organizations`: an organization, and its first owner's invitation, shown once. */
export const operatorCreateOrg = (draft: OrgDraft): Promise<Result<OrgMade>> => request("OperatorCreateOrg", { body: draft });

/** `POST /operator/organizations/{id}/limit`: how many sessions it may have open at once; -1 for no limit. */
export const operatorLimit = (id: string, draft: LimitDraft): Promise<Result<Done>> => request("OperatorLimit", { id, body: draft });

/** `POST /operator/organizations/{id}/invite`: an invitation to join it as an owner, shown once. */
export const operatorInviteOwner = (id: string): Promise<Result<Link>> => request("OperatorInviteOwner", { id });

/** `GET /operator/organizations/{id}/deletion`: what deleting an organization would do, for the operator. */
export const operatorOrgDeletion = (id: string): Promise<Result<OrgDeletion>> => request("OperatorOrgDeletion", { id });

/** `POST /operator/organizations/{id}/deletion`: permanently deletes an organization, for the operator. */
export const operatorDeleteOrg = (id: string, draft: DeletionDraft): Promise<Result<OrgDeleted>> => request("OperatorDeleteOrg", { id, body: draft });

/** `GET /operator/people`: every account on the server. */
export const operatorPeople = (): Promise<Result<OperatorPeople>> => request("OperatorPeople");

/** `POST /operator/people/{id}/reset`: a reset link for any account, recorded in each of its organizations' logs. */
export const operatorReset = (id: string): Promise<Result<Link>> => request("OperatorReset", { id });

/** `POST /operator/people/{id}/disable`: the account opens nothing; its streams end and its sessions are saved and stopped. */
export const operatorDisable = (id: string): Promise<Result<Done>> => request("OperatorDisable", { id });

/** `POST /operator/people/{id}/enable`: a disabled account opens again, with its memberships and sessions; its old keys and reset links stay revoked. */
export const operatorEnable = (id: string): Promise<Result<Done>> => request("OperatorEnable", { id });

/** `GET /operator/people/{id}/deletion`: what deleting an account would do, for the operator. */
export const operatorPersonDeletion = (id: string): Promise<Result<AccountDeletion>> => request("OperatorPersonDeletion", { id });

/** `POST /operator/people/{id}/deletion`: permanently deletes a non-operator account, for the operator. */
export const operatorDeletePerson = (id: string, draft: DeletionDraft): Promise<Result<AccountDeleted>> => request("OperatorDeletePerson", { id, body: draft });

/** `GET /server/error-reporting`: whether this server sends its error reports, and to whom, for anyone signed in. */
export const serverReports = (): Promise<Result<ReportsView>> => request("ServerReports");

/** `GET /operator/error-reporting`: the switch of error reports as its operator sees it. Never a DSN. */
export const operatorReports = (): Promise<Result<OperatorReports>> => request("OperatorReports");

/** `POST /operator/error-reporting`: on, to the destination the operator was shown, or off, from the revision read. */
export const setReports = (draft: ReportsDraft): Promise<Result<OperatorReports>> => request("SetReports", { body: draft });

/** `POST /sessions/{id}/terminals`: a ticket for a shell in the session's running workspace, or for the terminal `attach` names. */
export const openTerminal = (id: string, draft: TerminalDraft): Promise<Result<TerminalTicket>> => request("OpenTerminal", { id, body: draft });

/** `POST /sessions/{id}/terminals/{terminal}/close`: a terminal of the session closed, attached or detached, its shell stopped. */
export const closeTerminal = (id: string, terminal: string): Promise<Result<Done>> => request("CloseTerminal", { id, at: { terminal } });

/** `GET /sessions/{id}/terminals`: the session's open terminals, newest first. */
export const listTerminals = (id: string): Promise<Result<TerminalList>> => request("ListTerminals", { id });
