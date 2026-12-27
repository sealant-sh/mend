import { SessionLaunchRecordsRepo, WorktreesRepo } from "@mend/db";
import { SealantWorkspaceId } from "@mend/domain";
import {
  type HarnessLayout,
  type SessionRepository as SessionRepositoryRow,
} from "@mend/domain/workbench";
import {
  forkSealantBackground,
  type WorkspaceRef,
  type SealantPlatformServices,
  SealantWorkspaces,
  SealantProcesses,
} from "@mend/sealant";
import { Effect, Context, Layer, type Scope } from "effect";

import { processUserOf } from "../../harness-layout.ts";
import { HARNESS_HOME_MOUNT_PATH } from "../../harness-state.ts";
import { personPlacesOf } from "../../person-deliveries.ts";
import { placedCheckouts } from "../../placed-checkouts.ts";
import { worktreeNote, worktreeNoteExec } from "../../worktree-note.ts";
import { standbyLaunchIdOf } from "../capture.ts";
import { CaptureLaunchSetup } from "../capture/launch-setup.ts";
import { ProcessWatch } from "../drains/process-watch.ts";
import { ExecutorLayouts } from "../executors/layouts.ts";
import type { ExecutorLayoutsShape } from "../executors/layouts.ts";
import { SessionPrincipals } from "../principals.ts";
import { AgentMemoryDelivery } from "../provisioning/agent-memory-delivery.ts";
import { ConversationCarries } from "../provisioning/conversation-carry.ts";
import { DotfilesBootstraps } from "../provisioning/dotfiles-bootstraps.ts";
import { LaunchSteps } from "../provisioning/launch-steps.ts";
import { LinkedProjects } from "../provisioning/linked-projects.ts";
import { type PersonDelivered, PersonDeliveries } from "../provisioning/person-delivery.ts";
import { PersonHomeDeliveries } from "../provisioning/person-home-deliveries.ts";
import { SecretFilesDelivery } from "../provisioning/secret-files-delivery.ts";
import { SessionRepositoryLinks } from "../provisioning/session-repositories.ts";
import { SkillsDelivery } from "../provisioning/skills-delivery.ts";
import { WorkspaceFiles } from "../provisioning/workspace-files.ts";
import { SECRET_FILES_SUMMARY_PREFIX, SessionWords } from "../session-words.ts";
import type { SessionWordsShape } from "../session-words.ts";
import { failureWords, onFailureOrDefect, warnOnFailure } from "../unrecorded.ts";
import { ColdExecutors } from "./cold-executors.ts";
import {
  type ClaimedPerson,
  type FreshLaunchContext,
  type FreshLaunchError,
  type ProvisionedExecutor,
} from "./fresh-launch-state.ts";
import { HarnessStateRestores } from "./harness-state-restore.ts";
import { asksInteractiveShell, interactiveShellArgv } from "./launch-plan.ts";

/** A fresh launch's workspace, set up for its agent: what the agent start reads of it. */
export interface FreshWorkspaceSetUp {
  readonly provisioned: ProvisionedExecutor;
  /** Who Remote-SSH runs as in the executor, as its create or a claimed standby's prepare found it. */
  readonly remoteSsh: ProvisionedExecutor["remoteSsh"];
  readonly workspace: WorkspaceRef;
  readonly workspaceImage: ProvisionedExecutor["workspaceImage"];
  readonly environmentManifest: ProvisionedExecutor["environmentManifest"];
  /** The launch asks for the image's login shell, not the session's harness. */
  readonly interactiveShell: boolean;
  /** A person-layout executor: every delivery is the launcher's own, into their own home. */
  readonly personExecutor: boolean;
  /** The argv after the saved conversation was opened in it. */
  readonly shapedArgv: ReadonlyArray<string>;
  readonly personDelivered: PersonDelivered | null;
  /** Codex may summarise every thread in its home (no other person's is there). */
  readonly codexMemoryOn: boolean;
  readonly repositories: ReadonlyArray<SessionRepositoryRow>;
  readonly resourceEnv: Effect.Success<ReturnType<SessionWordsShape["resourceEnvOf"]>>;
  readonly executorLayout: HarnessLayout;
  readonly layoutFallback: string | null;
  /** The launcher's own user in a person-layout executor; null where the agent runs as root. */
  readonly startAs: Effect.Success<
    ReturnType<ExecutorLayoutsShape["layoutSteps"]["processAs"]>
  > | null;
  /** Why the dependency install did not run, said on the session line once the launch starts. */
  readonly dependencyInstallSkipped: string | null;
}

/** A fresh launch's workspace set up for its agent: bound, restored, delivered to and its resources prepared. */
export interface FreshWorkspaceSetupsShape {
  /**
   * The provisioned executor made ready for the agent: the worktree bound (co-located), the launch
   * recorded on the row, the owner's git author and shell profile, saved state restored, the
   * person's or the shared home's deliveries (secret files, skills, memory, Codex conversations,
   * the pi profile), repositories relinked, resources prepared, and dependencies installed.
   */
  readonly setUpWorkspace: (
    ctx: FreshLaunchContext,
    provisioned: ProvisionedExecutor,
    claimedPerson: ClaimedPerson | null,
  ) => Effect.Effect<FreshWorkspaceSetUp, FreshLaunchError>;
}

export class FreshWorkspaceSetups extends Context.Service<
  FreshWorkspaceSetups,
  FreshWorkspaceSetupsShape
>()("@mend/sessions/engine/launches/FreshWorkspaceSetups") {
  static readonly make: Effect.Effect<
    FreshWorkspaceSetupsShape,
    never,
    | WorktreesRepo
    | Scope.Scope
    | SealantPlatformServices
    | SessionLaunchRecordsRepo
    | SessionPrincipals
    | SessionWords
    | CaptureLaunchSetup
    | ExecutorLayouts
    | PersonDeliveries
    | PersonHomeDeliveries
    | DotfilesBootstraps
    | LinkedProjects
    | LaunchSteps
    | WorkspaceFiles
    | SecretFilesDelivery
    | SkillsDelivery
    | AgentMemoryDelivery
    | ConversationCarries
    | SessionRepositoryLinks
    | ProcessWatch
    | ColdExecutors
    | HarnessStateRestores
  > = Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const sealantWorkspaces = yield* SealantWorkspaces;
    const sessionLaunchRecords = yield* SessionLaunchRecordsRepo;
    const { capture } = yield* SessionPrincipals;
    const worktrees = yield* WorktreesRepo;
    const sealantProcesses = yield* SealantProcesses;
    const { noteLaunchWords, resourceEnvOf, remoteSshResetLine } = yield* SessionWords;
    const { installDependenciesIfNeeded } = yield* CaptureLaunchSetup;
    const { layoutSteps } = yield* ExecutorLayouts;
    const { peopleLiveIn } = yield* PersonDeliveries;
    const { deliverToPerson, scrubOpencodeAs } = yield* PersonHomeDeliveries;
    const { personDeliveryLock } = yield* DotfilesBootstraps;
    const { bindLinkedProjects, resolveLinkedProjects } = yield* LinkedProjects;
    const { timeLaunchStep } = yield* LaunchSteps;
    const { applyGitAuthor, applyDefaultShellProfile, relocateHarnessHome } = yield* WorkspaceFiles;
    const { evictReservedSecretFiles, deliverSecretFiles } = yield* SecretFilesDelivery;
    const { deliverSkillsToWorkspace, deliverPiProfile } = yield* SkillsDelivery;
    const { handOverAgentMemory, deliverAgentMemory } = yield* AgentMemoryDelivery;
    const { carryCodexConversations, withholdCodexThreads } = yield* ConversationCarries;
    const { relinkRepositories, addLinkedRepositories } = yield* SessionRepositoryLinks;
    const { settleSession } = yield* ProcessWatch;
    const { acceptExecutor, holdUnrecorded } = yield* ColdExecutors;
    const { restoreHarnessState } = yield* HarnessStateRestores;

    const setUpWorkspace = Effect.fn("FreshWorkspaceSetups.setUpWorkspace")(function* (
      ctx: FreshLaunchContext,
      provisioned: ProvisionedExecutor,
      claimedPerson: ClaimedPerson | null,
    ) {
      const { sessionId, admitted, hold } = ctx;
      const { session, project, manifest, ownerUserId } = admitted;
      const { argv, resumeId: protocolResumeId } = admitted.plan;
      // A claimed person standby's layout, as its prepare found it, and its owner's dotfiles,
      // resolved at claim; anything else as provisioned.
      const launched = claimedPerson === null ? provisioned : { ...provisioned, ...claimedPerson };
      const { workspace, workspaceImage, environmentManifest } = provisioned;
      holdUnrecorded(ctx, workspace);
      // A standby claimed outside capture mode is the session's from here on, as a cold create
      // is from its accepted create (`acceptExecutor`).
      if (capture !== null && !hold.executorCreated) {
        yield* acceptExecutor(ctx, workspace, hold.launchId ?? standbyLaunchIdOf(sessionId));
      }
      // Standby (ADR-0001): the workspace mounted the project's worktrees root; point its
      // working directory at THIS session's worktree before anything looks for the repo. The
      // daemon records the bind and the platform re-applies it on every relaunch. Capture
      // mode binds nothing: sealantd materialised the head capture, claimed the lease, and
      // the harness starts on the executor's own disk.
      if (capture === null) {
        yield* sealantWorkspaces.bindWorkspace(workspace.id, { subpath: session.worktree }).pipe(
          onFailureOrDefect((cause) =>
            settleSession(
              sessionId,
              "failed",
              `launch failed: could not bind the worktree — ${failureWords(cause)}`,
            ).pipe(
              Effect.ignore({
                log: "Warn",
                message: "session engine: settle session failed; skipped",
              }),
            ),
          ),
        );
        yield* bindLinkedProjects(workspace, project, ownerUserId);
      }
      yield* sessionLaunchRecords.setWorkspaceImage(sessionId, workspaceImage);
      // Stamped alongside the image: what this session ACTUALLY launched with — the repo
      // url+ref that was cloned and the exact snapshot sha the store packed (for a hot
      // workspace: whatever the prewarm actually applied).
      yield* sessionLaunchRecords.setDotfiles(sessionId, launched.dotfiles);
      yield* sessionLaunchRecords.setBoatKey(sessionId, provisioned.boatKey);
      // The owner's git author (docs/GIT-ACCESS.md, "Git author"), for a cold workspace and a
      // claimed standby alike: system config, written before the harness starts, so dotfiles
      // and repository config still decide over it.
      // In a person-layout executor no `git config --system user.*` is written: each person's
      // author went into their own `~/.config/git/config` when their user was made
      // (docs/adr/0016, decision 4), the launcher's at prepare.
      if (launched.executorLayout !== "person") {
        yield* applyGitAuthor(sessionId, workspace, ownerUserId);
      }
      // In a person-layout executor every delivery is the launcher's own, into their own home,
      // as them (docs/adr/0016, Delivery 15, `deliverToPerson`): nothing goes into `/root` or the
      // shared harness home, which nobody's process reads there.
      const personExecutor = launched.executorLayout === "person";
      // Mend's default shell profile, beside it and for the same launches: dotfiles were
      // applied at boot, so only a file they left absent is written.
      if (!personExecutor) {
        yield* applyDefaultShellProfile(sessionId, workspace, project, workspaceImage);
      }

      // A relaunch restores the ORIGINAL harness's saved state into the
      // fresh workspace before anything starts — for a same-harness launch
      // that also turns it into a NATIVE resume (load-bearing: a failure
      // settles the launch); for a cross-harness or shell launch it is
      // best-effort context riding beside the import. Automatic: state was
      // harvested at the previous settle, nothing was asked of the user.
      // The bash sentinel means "an interactive shell", not literally bash:
      // launch the image's login shell so the owner's dotfiles apply to the
      // shell they actually get.
      const interactiveShell = asksInteractiveShell(argv);
      const shapedArgv = yield* restoreHarnessState(
        ctx,
        workspace,
        interactiveShell ? interactiveShellArgv(workspaceImage) : argv,
      );

      if (provisioned.referenceMounts.length > 0) {
        yield* sessionLaunchRecords.setReferenceMounts(sessionId, provisioned.referenceMounts);
      }
      if (provisioned.extraMounts.length > 0) {
        yield* sessionLaunchRecords.setExtraMounts(sessionId, provisioned.extraMounts);
      }
      // Make harness state durable from the first turn. Restore, connected-account injection and
      // native imports write into $HOME first; this step moves them into the durable root and
      // replaces each harness directory with a symlink before the process starts. Capture mode's
      // root is local to sealantd, so it does not need the co-located permission keeper.
      // The launcher's own deliveries in a person executor (docs/adr/0016, Delivery 15): made by
      // prepare, so this is their first process here.
      const personDelivered: PersonDelivered | null =
        personExecutor && hold.launchLayout.layout === "person"
          ? yield* deliverToPerson({
              session,
              workspace,
              home: {
                identity: hold.launchLayout.launcher,
                user: processUserOf(hold.launchLayout.launcher),
                made: true,
              },
              agent: true,
              harness: interactiveShell ? "shell" : session.harness,
              dotfiles: {
                archives: launched.personDotfiles,
                record: launched.dotfiles,
              },
              resumeId:
                manifest !== null && manifest.harness === session.harness
                  ? manifest.providerSessionId
                  : protocolResumeId,
            }).pipe(timeLaunchStep(sessionId, "person-delivery"))
          : null;
      // A restored opencode database of anyone prepare made: scrubbed as them, off the launch
      // path (decision 8a); the launcher's own opencode was scrubbed before it starts above.
      if (personExecutor && hold.launchLayout.layout === "person") {
        const scrubbedBeforeStart =
          session.harness === "opencode" && !interactiveShell
            ? hold.launchLayout.launcher.accountId
            : null;
        for (const person of launched.opencodeRestored) {
          // The launcher's own opencode was scrubbed before it starts; it holds the database now.
          if (person.accountId === scrubbedBeforeStart) continue;
          yield* forkSealantBackground(
            personDeliveryLock(workspace.id, person.accountId).withPermit(
              scrubOpencodeAs(
                sessionId,
                workspace,
                {
                  person,
                  user: processUserOf(person),
                  sessionId,
                  places: personPlacesOf(HARNESS_HOME_MOUNT_PATH, person),
                },
                "prepare",
              ),
            ),
            scope,
          );
        }
      }
      // A secret file delivered at a path reserved since goes before its directory is captured,
      // or the launch stops here: relocating anyway could save it.
      if (!personExecutor) {
        yield* evictReservedSecretFiles(session, workspace).pipe(
          timeLaunchStep(sessionId, "reserved-secret-eviction"),
        );
      }
      // In a person executor nothing personal is relocated into `/root`'s place: each person's
      // home links its conversation state into their own saved directory, made at prepare.
      const relocation = relocateHarnessHome(session, workspace).pipe(
        timeLaunchStep(sessionId, "home-relocation"),
      );
      if (!personExecutor && capture === null) {
        // Keep the established co-located policy: report a failed mount relocation but let the
        // launch continue. Capture executors are disposable, so their failure is load-bearing.
        yield* relocation.pipe(
          Effect.catch((error) =>
            Effect.logWarning("session engine: harness-home relocation failed").pipe(
              Effect.annotateLogs({ sessionId, error: String(error) }),
            ),
          ),
        );
      } else if (!personExecutor) {
        yield* relocation;
        // Capture mode mounts nothing: the skills the co-located store writes beside the
        // mounted harness home go into this workspace's own, now that it is in place.
        yield* deliverSkillsToWorkspace(session, project, workspace).pipe(
          timeLaunchStep(sessionId, "skills"),
          Effect.catch((error) =>
            Effect.logWarning("session engine: skills were not delivered to the workspace").pipe(
              Effect.annotateLogs({ sessionId, message: error.message }),
            ),
          ),
        );
      }
      // Codex in a person's own home summarises only their own conversations: nothing of anyone
      // else's is in their saved directory, so nothing is withheld (docs/adr/0016, decision 9).
      let codexMemoryOn = true;
      if (!personExecutor) {
        yield* handOverAgentMemory(session, workspace).pipe(
          timeLaunchStep(sessionId, "memory-handover"),
        );
        yield* deliverAgentMemory(session, project, workspace).pipe(
          timeLaunchStep(sessionId, "memory-delivery"),
          Effect.catch((error) =>
            Effect.logWarning("session engine: agent memory was not delivered").pipe(
              Effect.annotateLogs({ sessionId, message: error.message }),
            ),
          ),
        );
        const carried = yield* carryCodexConversations(session, project, workspace).pipe(
          timeLaunchStep(sessionId, "codex-conversations"),
          warnOnFailure("session engine: codex conversations were not carried", sessionId, []),
        );
        codexMemoryOn = yield* withholdCodexThreads(session, workspace, shapedArgv, carried).pipe(
          timeLaunchStep(sessionId, "codex-thread-isolation"),
        );
        // Every failure stops the launch, and the workspace is reaped in both modes: its id is
        // not on the row yet.
        yield* deliverPiProfile(
          session,
          project,
          workspace,
          ownerUserId === session.ownerUserId ? ownerUserId : null,
        ).pipe(timeLaunchStep(sessionId, "pi-profile"));
        // The owner's secret files (docs/adr/0010): into the executor's own home, which no
        // capture root covers, before the harness starts.
        yield* deliverSecretFiles(session, workspace).pipe(
          timeLaunchStep(sessionId, "secret-delivery"),
          Effect.catch((error) =>
            Effect.logWarning("session engine: secret files were not written").pipe(
              Effect.annotateLogs({ sessionId, message: error.message }),
              Effect.andThen(
                noteLaunchWords(
                  sessionId,
                  `${SECRET_FILES_SUMMARY_PREFIX} · not written · ${error.message}`,
                ),
              ),
            ),
          ),
        );
      }
      // Repositories added in an earlier launch (docs/adr/0011): their files came back with the
      // worktree, their links did not. A relink that cannot run costs the links, never the launch.
      const noRepositories: ReadonlyArray<SessionRepositoryRow> = [];
      const relinked = yield* relinkRepositories(session, workspace).pipe(
        timeLaunchStep(sessionId, "repository-links"),
        // A platform error or a store that did not answer is not the launch's to fail on.
        warnOnFailure("session engine: repositories were not relinked", sessionId, noRepositories),
      );
      // A captured workspace mounts nothing, so its project's linked projects are added as
      // repositories instead (docs/adr/0011 "Linked projects"). Their clones run in the engine's
      // lifetime: the agent starts without waiting, and the note names them as on their way.
      const repositories =
        capture === null
          ? relinked
          : yield* resolveLinkedProjects(project, ownerUserId).pipe(
              Effect.flatMap((links) =>
                links.length === 0
                  ? Effect.succeed(relinked)
                  : addLinkedRepositories(
                      session,
                      workspace,
                      links.map(({ link, linked }) => ({ name: link.name, linked })),
                    ),
              ),
              timeLaunchStep(sessionId, "linked-repositories"),
            );
      // Prepare resources before the note observes them, including tables first adopted on launch.
      const resourceEnv = yield* resourceEnvOf(session, workspace, ownerUserId, true).pipe(
        timeLaunchStep(sessionId, "resources"),
      );
      // Per-person harness homes (docs/adr/0016): in a person-layout executor the launcher's
      // processes run as their own user, made at prepare (so this adds no exec). Elsewhere
      // nothing changes: the agent and the install run as root.
      const executorLayout = launched.executorLayout;
      const layoutFallback: string | null = launched.layoutFallback;
      const startAs =
        executorLayout === "person"
          ? yield* layoutSteps.processAs({
              workspace,
              launchId: hold.launchId,
              accountId: ownerUserId,
              sessionId,
              worktreeId: session.worktreeId,
              harness: interactiveShell ? "shell" : session.harness,
              live: peopleLiveIn(SealantWorkspaceId.make(workspace.id)),
              onSshReset: remoteSshResetLine(sessionId),
            })
          : null;

      // The project's own context, in the folder its repositories sit in. As the launcher where
      // they have a user of their own, so their agent can add to the file.
      if (session.rootWorktreeId !== null) {
        yield* placedCheckouts(worktrees, session.worktreeId).pipe(
          Effect.flatMap((checkouts) =>
            sealantProcesses.exec(
              workspace.id,
              worktreeNoteExec(worktreeNote(project.name, checkouts)),
              startAs === null ? undefined : { user: startAs.user },
            ),
          ),
          Effect.flatMap((written) =>
            written.exitCode === 0
              ? Effect.void
              : Effect.logWarning("session engine: the worktree note was not written").pipe(
                  Effect.annotateLogs({ sessionId, stderr: written.stderr.trim().slice(-400) }),
                ),
          ),
          timeLaunchStep(sessionId, "worktree-note"),
          warnOnFailure("session engine: the worktree note was not written", sessionId, undefined),
        );
      }

      // Capture mode: the dependency tree for THIS executor's platform, before the harness.
      // Said on the session line once the launch starts, like `setupSkippedFrom`.
      let dependencyInstallSkipped: string | null = null;
      if (capture !== null) {
        dependencyInstallSkipped = yield* installDependenciesIfNeeded(
          session,
          project,
          workspace,
          startAs?.user,
        ).pipe(
          timeLaunchStep(sessionId, "dependencies"),
          Effect.catch((error) =>
            Effect.logWarning("session engine: dependency install did not run").pipe(
              Effect.annotateLogs({ sessionId, error: String(error) }),
              Effect.as(null),
            ),
          ),
        );
      }

      return {
        provisioned,
        remoteSsh: launched.remoteSsh,
        workspace,
        workspaceImage,
        environmentManifest,
        interactiveShell,
        personExecutor,
        shapedArgv,
        personDelivered,
        codexMemoryOn,
        repositories,
        resourceEnv,
        executorLayout,
        layoutFallback,
        startAs,
        dependencyInstallSkipped,
      } satisfies FreshWorkspaceSetUp;
    });

    return FreshWorkspaceSetups.of({ setUpWorkspace });
  });

  static readonly layerNoDeps: Layer.Layer<
    FreshWorkspaceSetups,
    never,
    | WorktreesRepo
    | SealantPlatformServices
    | SessionLaunchRecordsRepo
    | SessionPrincipals
    | SessionWords
    | CaptureLaunchSetup
    | ExecutorLayouts
    | PersonDeliveries
    | PersonHomeDeliveries
    | DotfilesBootstraps
    | LinkedProjects
    | LaunchSteps
    | WorkspaceFiles
    | SecretFilesDelivery
    | SkillsDelivery
    | AgentMemoryDelivery
    | ConversationCarries
    | SessionRepositoryLinks
    | ProcessWatch
    | ColdExecutors
    | HarnessStateRestores
  > = Layer.effect(this, this.make);
}
