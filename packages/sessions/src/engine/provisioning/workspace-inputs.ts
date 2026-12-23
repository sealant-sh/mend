import { type SessionId, type WorktreeId, type SessionRuntime } from "@mend/domain";
import {
  type SessionPurpose,
  type Project,
  type SessionDotfilesNotApplied,
  type WorktreeAccessPolicyPin,
  MEND_GROUP,
  type BoatProblem,
  isBoatLaunchRefusalCode,
  type LinuxIdentity,
} from "@mend/domain/workbench";
import { SealantPlatformError, type CaptureOwnerMap, type WorkspaceRef } from "@mend/sealant";
import {
  type WorkspaceCredentialsOptions,
  type Harness,
  codex,
  claudeCode,
  antigravity,
  opencode,
} from "@sealant/sdk";
import { Effect, Cause, Option } from "effect";

import { type LaunchLayout } from "../../harness-layout-steps.ts";
import { type ResolvedPairedNode } from "../placement/index.ts";
import { failureWords, onFailureOrDefect } from "../unrecorded.ts";

/** Credentials ride connected accounts (references only); harness picks image behavior. */
export const withGitHubCredentialFallback = (
  harnessCredentials: WorkspaceCredentialsOptions,
): ReadonlyArray<WorkspaceCredentialsOptions | undefined> => [
  { ...harnessCredentials, github: true },
  harnessCredentials,
  { github: true },
  undefined,
];

/** Try Antigravity alongside the other connected accounts, then without it. A named
 * refusal removes all further attempts that ask for the refused provider. */
const withOptionalAntigravity = (
  attempts: ReadonlyArray<WorkspaceCredentialsOptions | undefined>,
): ReadonlyArray<WorkspaceCredentialsOptions | undefined> =>
  attempts.flatMap((credentials) => [{ ...credentials, antigravity: true }, credentials]);

/** Never ask for another agent's login without the selected one in a shared home. */
const withOtherAgentLogins = (
  own: "claude" | "codex",
  other: "claude" | "codex",
): ReadonlyArray<WorkspaceCredentialsOptions | undefined> => [
  ...withOptionalAntigravity([
    { [own]: true, [other]: true, github: true },
    { [own]: true, github: true },
    { [own]: true, [other]: true },
    { [own]: true },
  ]),
  { github: true },
  undefined,
];

export const platformShape = (
  harness: string,
  /**
   * The launcher chose "Give my sessions only the selected agent's login" (`UserAgentLoginsRepo`):
   * an agent session gets only its own login alongside GitHub.
   */
  selectedOnly = false,
): {
  harness: Harness;
  credentialAttempts: ReadonlyArray<WorkspaceCredentialsOptions | undefined>;
  /** What the launch starts, which decides the logins a person launch needs (`loginNeedOf`). */
  starts: string;
} => {
  switch (harness) {
    case "codex":
      return {
        harness: codex(),
        credentialAttempts: selectedOnly
          ? withGitHubCredentialFallback({ codex: true })
          : withOtherAgentLogins("codex", "claude"),
        starts: harness,
      };
    case "claude":
      return {
        harness: claudeCode(),
        credentialAttempts: selectedOnly
          ? withGitHubCredentialFallback({ claude: true })
          : withOtherAgentLogins("claude", "codex"),
        starts: harness,
      };
    case "antigravity":
      return {
        harness: antigravity(),
        credentialAttempts: selectedOnly
          ? withGitHubCredentialFallback({ antigravity: true })
          : [
              { antigravity: true, claude: true, codex: true, github: true },
              { antigravity: true, codex: true, github: true },
              { antigravity: true, claude: true, github: true },
              { antigravity: true, github: true },
              { antigravity: true, claude: true, codex: true },
              { antigravity: true, codex: true },
              { antigravity: true, claude: true },
              { antigravity: true },
              { github: true },
              undefined,
            ],
        starts: harness,
      };
    case "shell":
      // A shell is an open workbench: the unified image carries EVERY baked
      // agent CLI, so a shell session gets every harness's credentials — the
      // user may open any agent from inside.
      // The ladder degrades PER PROVIDER, never per bundle: a create that
      // names an account the user has not connected fails whole, so a
      // codex-only user must still reach `{ codex }` — the SDK offers no way
      // to ask which accounts exist, so Mend probes from most to least.
      return {
        harness: codex(),
        credentialAttempts: withOptionalAntigravity([
          { claude: true, codex: true, github: true },
          { codex: true, github: true },
          { claude: true, github: true },
          { claude: true, codex: true },
          { codex: true },
          { claude: true },
          { github: true },
          undefined,
        ]),
        starts: harness,
      };
    case "opencode":
    case "pi": {
      // Baked into the unified image with every other agent CLI (sealant 0.39): the shell's
      // shape, with the tool's own ChatGPT login (its own connected account, sealant#823) tried
      // on every rung first. Without one the tool still starts, on an API key or a /login of
      // its own, so the login is optional and a refusal of it drops it from every later rung.
      const shell = platformShape("shell");
      return {
        ...shell,
        credentialAttempts: shell.credentialAttempts.flatMap((credentials) => [
          { ...credentials, [harness]: true },
          credentials,
        ]),
        starts: harness,
      };
    }
    default:
      return {
        harness: opencode(),
        credentialAttempts: [{ github: true }, undefined],
        starts: harness,
      };
  }
};

/** A Boat workspace's failure as the Boat failure table keys it, or null when it is not one. */
export const boatProblemOf = (error: SealantPlatformError): BoatProblem | null =>
  error.boat !== undefined
    ? { kind: error.boat.kind, failure: error.boat }
    : isBoatLaunchRefusalCode(error.code)
      ? { kind: error.code, coreMessage: error.message }
      : null;

/**
 * A launch's dotfiles record with every source it resolved said not applied for `reason` (none
 * without one), beside what was already left out.
 */
/** A person standby's dotfiles at warm: none, resolved at its claim (`provisionWorkspace`). */
export const NO_DOTFILES = {
  repository: null,
  snapshotSha: null,
  archives: [],
  notApplied: [],
};

/**
 * The capture owner map a person standby boots with (docs/adr/0016, per-person standbys): its
 * owner alone, as the worktree's owner and its one person. Complete for any worktree a person
 * standby serves (`standbyLayoutFor`): no `people/` in its head, and its change owner is the
 * launcher, who is the standby's owner. The claim names the same map (`captureReplan`'s
 * `expectedOwnerMap`), which sealant compares with the one the standby booted with.
 */
export const standbyOwnerMapOf = (owner: LinuxIdentity): CaptureOwnerMap => ({
  gid: MEND_GROUP.gid,
  worktreeUid: owner.uid,
  people: [{ id: owner.accountId, uid: owner.uid }],
});

export const withDotfilesNotApplied = (
  notApplied: ReadonlyArray<SessionDotfilesNotApplied>,
  resolved: { readonly repository: object | null; readonly snapshotSha: string | null },
  reason: string | null,
): ReadonlyArray<SessionDotfilesNotApplied> => {
  if (reason === null) return notApplied;
  const said = new Set(notApplied.map((entry) => entry.source));
  return [
    ...notApplied,
    ...(resolved.repository === null || said.has("repository")
      ? []
      : [{ source: "repository" as const, reason }]),
    ...(resolved.snapshotSha === null || said.has("snapshot")
      ? []
      : [{ source: "snapshot" as const, reason }]),
  ];
};

/** Anonymous worktrees are keyed by their own id, named ones by the name. */
/** Where a linked project is bound inside the workspace (ADR-0001). */
export const linkedProjectMountPath = (name: string) => `/workspace/repos/${name}`;

/** What `provisionWorkspace` makes a workspace from. */
export interface ProvisionWorkspaceInput {
  readonly project: Project;
  readonly runtime: SessionRuntime | null;
  /** When set, launch on this resolved paired compute node instead of the server runtime. */
  readonly pairedNode?: ResolvedPairedNode | null;
  /**
   * The worktree's Access policy pin (null: a worktree from before policies, Standard).
   * Omitted for a standby, which runs under the project's own policy and serves only a
   * worktree that pinned the same rules (`hotFingerprint`'s `accessPolicyHash`).
   */
  readonly accessPolicy?: WorktreeAccessPolicyPin | null;
  readonly purpose?: SessionPurpose | null;
  readonly sessionId: SessionId;
  /** The session socket dir from `socketHost.start`, mounted at `/run/mend`. */
  readonly socketDir: string;
  readonly shape: ReturnType<typeof platformShape>;
  readonly ownerUserId: string | null;
  /** Told why the launch did not start: its words, and the failure itself. */
  readonly onFailure: (message: string, failure?: unknown) => Effect.Effect<void>;
  /**
   * The platform accepted the create: from here on an executor exists. Runs before anything
   * executes in it, so the caller can make the executor addressable first.
   */
  readonly onCreated?: (workspace: WorkspaceRef) => Effect.Effect<void>;
  /**
   * What a setup command's failure does with the executor; a plain stop unless the caller
   * says. A capture-mode launch drains it instead: a setup command may already have written
   * work only that executor holds.
   */
  readonly abandon?: (workspace: WorkspaceRef, message: string) => Effect.Effect<void>;
  /**
   * A capture-mode standby: nothing executes in it until it is claimed (`prepareExecutor`
   * runs at claim instead, after the replan).
   */
  readonly deferPreparation?: boolean;
  /** The harness the launch starts: warmed while the setup runs (`forkHarnessWarmup`). */
  readonly warmHarness?: string;
  /**
   * The saved capture this executor lays the worktree down from (`restoredCaptureOf`), read
   * before the create; null or absent when it is laid down fresh.
   */
  readonly restoredFrom?: number | null;
  /**
   * Makes the create idempotent on the platform (sealant's next SDK): `onAsking` runs once,
   * right before the first create is asked, so the key is on the row before any executor
   * can exist under it.
   */
  readonly createKey?: {
    readonly key: string;
    readonly onAsking: Effect.Effect<void>;
  };
  /**
   * The physical executor this create makes — its launch identity (cross-repo decision 5):
   * the create's idempotency key, minted before it. Its channel token is issued for it and
   * its `plan.get` names it; no other executor ever shares it.
   */
  readonly launchId: string;
  /**
   * Watches the create while it gets ready (`SealantWorkspaces.createWorkspace`): a launch says
   * on the session line whether the platform builds the image or boots the executor.
   */
  readonly watchCreate?: (workspaceId: string) => Effect.Effect<void>;
  /**
   * The launch's harness layout (docs/adr/0016), decided before this create, which commits
   * to it: a person launch asks for the launcher's logins in their own home.
   */
  readonly layout?: { readonly launch: LaunchLayout; readonly worktreeId: WorktreeId };
  /**
   * A person standby (docs/adr/0016, per-person standbys): booted before any worktree is
   * known, in its owner's per-person posture: their logins in their own home, no dotfiles
   * at boot, and the owner map naming them alone (`standbyOwnerMapOf`). Everything else of
   * a person launch runs at claim.
   */
  readonly standbyPerson?: Extract<LaunchLayout, { readonly layout: "person" }>;
  /**
   * `"none"` when a Boat launch's worktree binds no resource at create: the workspace is
   * promised never to be linked, so Boat builds it no resource gateway. Omitted on other
   * runtimes (a control plane older than the option refuses it), for a worktree with a
   * binding, and for a standby, which serves whichever worktree claims it.
   */
  readonly resources?: "none";
}

/** A provisioning step reported to `onFailure` when it fails, then failing as it did. */
export type FailureReport = <A, E extends { readonly message: string }>(
  effect: Effect.Effect<A, E>,
) => Effect.Effect<A, E>;

export const reportFailuresTo =
  (onFailure: ProvisionWorkspaceInput["onFailure"]): FailureReport =>
  (effect) =>
    effect.pipe(
      onFailureOrDefect((cause) =>
        onFailure(failureWords(cause), Option.getOrUndefined(Cause.findErrorOption(cause))).pipe(
          Effect.ignore({
            log: "Warn",
            message: "session engine: a provisioning failure was not reported",
          }),
        ),
      ),
    );
