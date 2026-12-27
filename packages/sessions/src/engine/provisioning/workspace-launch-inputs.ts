import * as fs from "node:fs/promises";

import {
  ReferencesRepo,
  SkillsRepo,
  ProjectEnvironmentRepo,
  ProjectSecretsRepo,
  ProjectClusterBindingsRepo,
  SessionListsRepo,
  LinuxIdentitiesRepo,
  ProjectRepositories,
  type ProjectsRepo,
  type WorktreesRepo,
  type ProjectMountsRepo,
  type ProjectLinksRepo,
  type FoldersRepo,
  type UserGitAuthorRepo,
  type SessionChannelTokensRepo,
  type InstanceRolesRepo,
  type UserDotfilesRepo,
  type SetupRunsRepo,
  type McpServersRepo,
  type DopplerRepo,
  type HotWorkspacesRepo,
  type UserAgentLoginsRepo,
  type OrganizationSettingsRepo,
  type OrganizationMembersRepo,
  type SessionLaunchRecordsRepo,
  type SessionLifecycleRepo,
  type SessionCaptureDrainsRepo,
  type SessionExecutorEvidenceRepo,
  type SessionExecutorsRepo,
  type SessionsRepo,
} from "@mend/db";
import { type SessionId, type WorktreeId } from "@mend/domain";
import {
  type ProjectRepository,
  type Reference,
  type ProjectClusterBindingsSnapshot,
  MEND_GROUP,
  NODE_IMAGE_PROJECT_ENV,
  type HarnessLayoutSource,
  type LinuxIdentity,
} from "@mend/domain/workbench";
import { type PublicOrigin, type NetworkConfig } from "@mend/network";
import {
  PersonLayoutPlatform,
  type CaptureOwnerMap,
  type SealantPlatformServices,
} from "@mend/sealant";
import {
  harnessHomePathOf,
  worktreesRootOf,
  SecretCipher,
  type SourcePolicy,
  type DotfilesStore,
  type DeploymentConfig,
} from "@mend/store";
import { type NetworkPolicy, type WorkspaceCaptureSource } from "@sealant/sdk";
import { Effect, Context, Layer } from "effect";

import {
  brokeredForLaunch,
  configuredPolicyMirrors,
  type BrokeredForLaunch,
} from "../../access-policy-enforcement.ts";
import {
  launchAccessPolicyOf,
  pinOrStandard,
  deliverableSecrets,
  accessPolicyAdmissionRefusal,
  launchNeedsNetworkPolicy,
  networkPolicyFor,
  AccessPolicyStore,
  type LaunchAccessPolicy,
} from "../../access-policy.ts";
import { type CaptureDrainPolicy, type CaptureRuntime } from "../../capture-runtime.ts";
import {
  DotfilesResolveError,
  type ResolvedDotfilesArchive,
  type DotfilesCloner,
} from "../../dotfiles.ts";
import {
  executorScopeOf,
  WORKSPACE_SESSION_SOCKET,
  LaunchExecutorSockets,
} from "../../executor-sockets.ts";
import {
  SHARED_AS_BEFORE,
  type LaunchLayout,
  type HarnessLayoutConfig,
} from "../../harness-layout-steps.ts";
import { type PrepareFinding } from "../../harness-layout.ts";
import { HARNESS_UPDATES_OFF_ENV, NO_PAGER_ENV } from "../../harness-seeds.ts";
import { HARNESS_HOME_MOUNT_PATH } from "../../harness-state.ts";
import { DOTFILES_NOT_ON_BOAT_SHARED } from "../../person-deliveries.ts";
import { type ResourceRuntime } from "../../resources/runtime.ts";
import { type SessionRepository } from "../../session-repository.ts";
import { SESSION_SOCKET_MOUNT_PATH } from "../../session-socket.ts";
import { mergeSkillLibraries, materializeSkills } from "../../skills.ts";
import { CaptureLaunchSetup } from "../capture/launch-setup.ts";
import { ExecutorWiring } from "../executors/wiring.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { SessionPrincipals } from "../principals.ts";
import { type SessionScopeRegistry } from "../session-scope-registry.ts";
import { LinkedProjects, type ResolvedLink } from "./linked-projects.ts";
import { PersonDotfiles } from "./person-dotfiles.ts";
import { logSkillsVacated } from "./skills-delivery.ts";
import {
  NO_DOTFILES,
  linkedProjectMountPath,
  type ProvisionWorkspaceInput,
  type FailureReport,
} from "./workspace-inputs.ts";

/** What a workspace is created from: its mounts and the repositories beside it, the harness home and dotfiles, the project's environment, secrets and cluster bindings under its Access policy, the executor scope it reports to, and a person launch's capture owner map. */
export interface WorkspaceLaunchInputsShape {
  /**
   * Create a live workspace over `worktree` — the create-time half of a launch, shared by
   * the cold launch path and the hot-session prewarm. Resolves every create-fixed input
   * (image, dotfiles, env, secrets, mounts), runs the credential ladder, executes
   * custom-image setup commands, and wires the in-workspace helper + git transport.
   * `onFailure` reports a readable message to the caller's ledger (session settle or pool
   * row) before the error propagates.
   */
  /**
   * What a workspace is created from: the repositories that may ride beside it and its mounts,
   * the harness home and the person's dotfiles, the project's environment, secrets and cluster
   * bindings under its Access policy, and the executor scope and capture source it reports to.
   */
  readonly resolveLaunchInputs: (
    input: ProvisionWorkspaceInput,
    report: FailureReport,
  ) => Effect.Effect<
    {
      selectedReferences: readonly Reference[] | never[];
      declaredMounts: { name: string; hostPath: string; readOnly: boolean }[];
      /** The session's own repository. */
      repository: ProjectRepository;
      linkedProjects: ResolvedLink[];
      workspaceMounts: (
        | { hostPath: string; mountPath: string; readOnly: boolean }
        | { hostPath: string; mountPath: string; readOnly?: never }
      )[];
      workspaceImage:
        | {
            readonly mode: "family";
            readonly os: "fedora" | "arch" | "nix" | "ubuntu";
            readonly packages: readonly string[];
            readonly shell: "bash" | "zsh" | "fish";
            readonly services: { readonly docker: boolean };
            readonly screen: boolean;
          }
        | {
            readonly mode: "custom";
            readonly baseImage: string;
            readonly packages: readonly string[];
            readonly setupCommands: readonly string[];
            readonly services: { readonly docker: boolean };
          };
      personLaunch: boolean;
      dotfilesRepository: {
        readonly url: string;
        readonly ref: string | null;
        readonly subdirectory: string | null;
        readonly manager: "auto" | "chezmoi" | "stow" | "copy";
        readonly bootstrap: boolean;
      } | null;
      dotfilesSnapshotSha: string | null;
      dotfilesArchives: never[] | ResolvedDotfilesArchive[];
      dotfilesNotApplied:
        | never[]
        | { readonly source: "repository" | "snapshot"; readonly reason: string }[];
      launchPolicy: LaunchAccessPolicy;
      brokered: BrokeredForLaunch;
      networkPolicy: NetworkPolicy | null;
      secretEnv: { [k: string]: string };
      clusterBindings: ProjectClusterBindingsSnapshot;
      clusterBindingNames: string[];
      scopeRuntime: "docker" | "host-vm" | "boat";
      executorScope: string | null;
      captureSource: { readonly source: WorkspaceCaptureSource } | null;
      unbindScope: Effect.Effect<void>;
      workspaceEnv:
        | { MEND_SESSION_ENDPOINT?: never; MEND_SESSION_ID?: never; MEND_ORIGIN: PublicOrigin }
        | { MEND_SESSION_ENDPOINT: string; MEND_SESSION_ID: SessionId; MEND_ORIGIN: PublicOrigin }
        | {
            MEND_SESSION_SOCKET: string;
            MEND_SESSION_ENDPOINT?: never;
            MEND_SESSION_ID?: never;
            MEND_ORIGIN: PublicOrigin;
          }
        | {
            MEND_SESSION_SOCKET: string;
            MEND_SESSION_ENDPOINT: string;
            MEND_SESSION_ID: SessionId;
            MEND_ORIGIN: PublicOrigin;
          };
      environmentManifest: {
        environmentRevision: number;
        environmentVariableNames: string[];
        secretRevision: number;
        secretNames: string[];
        clusterBindingRevision: number;
        clusterBindingNames: string[];
        clusterServiceAccount: string | null;
      };
    },
    DotfilesResolveError
  >;
  /**
   * A person launch's capture owner map (docs/adr/0016, decision 8): every person prepare may
   * make, and the change's owner (the owner of the worktree's first session) for the
   * worktree. Built only where the platform can hand it over.
   */
  readonly captureOwnerMapOf: (
    layout: {
      readonly layout: "person";
      readonly source: HarnessLayoutSource;
      readonly onMissing: PrepareFinding;
      readonly launcher: LinuxIdentity;
      readonly members: ReadonlyArray<LinuxIdentity>;
      readonly imageKey: string;
      readonly runtime: string;
    },
    worktreeId: WorktreeId,
  ) => Effect.Effect<{ gid: 40000; worktreeUid: number; people: { id: string; uid: number }[] }>;
}

/** What a workspace is created from: its mounts and the repositories beside it, the harness home and dotfiles, the project's environment, secrets and cluster bindings under its Access policy, the executor scope it reports to, and a person launch's capture owner map. */
export class WorkspaceLaunchInputs extends Context.Service<
  WorkspaceLaunchInputs,
  WorkspaceLaunchInputsShape
>()("@mend/sessions/engine/provisioning/WorkspaceLaunchInputs") {
  static readonly make: Effect.Effect<
    WorkspaceLaunchInputsShape,
    never,
    | PersonDotfiles
    | SkillsRepo
    | ReferencesRepo
    | AccessPolicyStore
    | ProjectEnvironmentRepo
    | ProjectSecretsRepo
    | ProjectClusterBindingsRepo
    | SecretCipher
    | PersonLayoutPlatform
    | SessionPrincipals
    | CaptureLaunchSetup
    | ExecutorWiring
    | LinkedProjects
    | LinuxIdentitiesRepo
    | SessionListsRepo
    | ProjectRepositories
  > = Effect.gen(function* () {
    const sessions = yield* SessionListsRepo;
    const projectRepositories = yield* ProjectRepositories;
    const harnessLayouts = yield* LinuxIdentitiesRepo;
    const { dotfilesNotPerPerson, resolveDotfiles } = yield* PersonDotfiles;
    const skillsRepo = yield* SkillsRepo;
    const references = yield* ReferencesRepo;
    const policyStore = yield* AccessPolicyStore;
    const launchSockets = yield* LaunchExecutorSockets;
    const projectEnvironment = yield* ProjectEnvironmentRepo;
    const projectSecrets = yield* ProjectSecretsRepo;
    const projectClusterBindings = yield* ProjectClusterBindingsRepo;
    const secretCipher = yield* SecretCipher;
    const personPlatform = yield* PersonLayoutPlatform;
    const { mendOrigin, capture } = yield* SessionPrincipals;
    const { sessionChannelLaunchEnv, captureSourceFor } = yield* CaptureLaunchSetup;
    const { restrictedAutoHosts } = yield* ExecutorWiring;
    const { refuseWorkspaceRepositories, declaredMountsOf, resolveLinkedProjects } =
      yield* LinkedProjects;

    /**
     * Create a live workspace over `worktree` — the create-time half of a launch, shared by
     * the cold launch path and the hot-session prewarm. Resolves every create-fixed input
     * (image, dotfiles, env, secrets, mounts), runs the credential ladder, executes
     * custom-image setup commands, and wires the in-workspace helper + git transport.
     * `onFailure` reports a readable message to the caller's ledger (session settle or pool
     * row) before the error propagates.
     */
    /**
     * What a workspace is created from: the repositories that may ride beside it and its mounts,
     * the harness home and the person's dotfiles, the project's environment, secrets and cluster
     * bindings under its Access policy, and the executor scope and capture source it reports to.
     */
    const resolveLaunchInputs = Effect.fnUntraced(function* (
      input: ProvisionWorkspaceInput,
      report: FailureReport,
    ) {
      const { project, sessionId, socketDir, shape, ownerUserId } = input;
      const launchLayout = input.layout?.launch ?? input.standbyPerson ?? SHARED_AS_BEFORE;
      // Before anything is read for the mounts: what they would hold passes the gate first.
      yield* refuseWorkspaceRepositories(project, ownerUserId).pipe(report);
      // What rides beside the worktree (plan §17, 2026-08-01): selected
      // references read-only at /workspace/ref/<name>, and the project's
      // declared host folders at /workspace/home/<name> — read-only unless
      // deliberately chosen otherwise. Resolved at provision; the session
      // records exactly what it received.
      const selectedReferences = yield* references
        .listForProject(project.id)
        .pipe(Effect.orElseSucceed(() => []));
      const declaredMounts = yield* declaredMountsOf(project);
      const linkedProjects = yield* resolveLinkedProjects(project, ownerUserId);
      // The durable harness home (harness-state.ts): a store-backed directory mounted
      // read-write into the workspace; boot symlinks each harness's `$HOME` state dirs into
      // it, so conversation state survives any workspace death. A failed mkdir costs
      // durability for this launch, never the launch itself, except a pi launch's: its profile
      // cannot be set up in a home that is not there, and it refuses (`deliverPiProfile`).
      const repository = yield* projectRepositories.ofProject(project);
      const harnessHome = harnessHomePathOf(repository.storePath, sessionId);
      const harnessHomeReady = yield* Effect.promise(() =>
        fs.mkdir(harnessHome, { recursive: true }).then(
          () => true,
          () => false,
        ),
      );
      if (!harnessHomeReady) {
        yield* Effect.logWarning("session engine: harness home could not be created").pipe(
          Effect.annotateLogs({ sessionId, harnessHome }),
        );
      }
      // Skills ride the harness home: the resolved libraries (optional owner's + the
      // project's, project wins by name) are written server-side before the
      // workspace boots; the boot relocation keeps mount-side files, so the
      // harness discovers them natively. Best-effort by design — a launch
      // never fails over its skills.
      if (harnessHomeReady) {
        const skillLibraries = yield* skillsRepo.forLaunch(ownerUserId, project.id);
        const resolvedSkills = mergeSkillLibraries(skillLibraries, {
          inheritUserSkills: project.inheritUserSkills,
        });
        yield* materializeSkills(harnessHome, resolvedSkills).pipe(
          Effect.flatMap((outcomes) => logSkillsVacated(sessionId, outcomes)),
          Effect.catchTag("SkillMaterializeError", (error) =>
            Effect.logWarning("session engine: skills were not materialized").pipe(
              Effect.annotateLogs({ sessionId, harnessHome, message: error.message }),
            ),
          ),
        );
      }
      const workspaceMounts = [
        // The worktrees' shared git metadata: every worktree's `.git` file points at the bare
        // repository by absolute path, so it must sit at that same path inside the workspace.
        // (The SDK derived this itself for a mount source; a standby root has many worktrees.)
        { hostPath: repository.storePath, mountPath: repository.storePath, readOnly: false },
        { hostPath: socketDir, mountPath: SESSION_SOCKET_MOUNT_PATH },
        ...(harnessHomeReady
          ? [{ hostPath: harnessHome, mountPath: HARNESS_HOME_MOUNT_PATH, readOnly: false }]
          : []),
        ...selectedReferences.map((reference) => ({
          hostPath: reference.path,
          mountPath: `/workspace/ref/${reference.name}`,
        })),
        ...declaredMounts.map((mount) => ({
          hostPath: mount.hostPath,
          mountPath: `/workspace/home/${mount.name}`,
          // Omitted = the blueprint default (read-only). Only rw is explicit.
          ...(mount.readOnly ? {} : { readOnly: false }),
        })),
        // Linked projects (ADR-0001): the linked project's worktrees root as a BINDABLE mount
        // — the launch binds the named worktree at /workspace/repos/<name> — plus its bare
        // repository at its own absolute path, for the worktrees' `.git` pointers.
        ...linkedProjects.flatMap(({ link, repository: linked }) => [
          { hostPath: linked.storePath, mountPath: linked.storePath, readOnly: false },
          {
            hostPath: worktreesRootOf(linked.storePath),
            mountPath: linkedProjectMountPath(link.name),
            readOnly: false,
            bindable: true,
          },
        ]),
      ];
      // The project's own image (docs/adr/0025). The caller records the one it ACTUALLY
      // provisioned with, so a later settings change never rewrites what a past session ran on.
      const workspaceImage = project.workspaceImage;
      // Dotfiles are the OWNER's (`resolveDotfiles`). Custom images skip dotfiles entirely. A
      // person launch applies none at boot (docs/adr/0016, decision 11): the launcher's go
      // through `dotfiles.apply` as them once prepare has made their user, or, where the
      // platform cannot do that yet, are not applied and the session says so. A shared launch
      // sends them with the create, which sealant's Boat runtime refuses, and `dotfiles.apply`
      // never writes root's home: a shared Boat launch starts without them and says so.
      const personLaunch = launchLayout.layout === "person";
      const {
        repository: dotfilesRepository,
        snapshotSha: dotfilesSnapshotSha,
        archives: dotfilesArchives,
        notApplied: dotfilesNotApplied,
      } = input.standbyPerson !== undefined
        ? // Resolved at claim, applied as the owner once prepare has made them.
          NO_DOTFILES
        : personLaunch && !personPlatform.dotfilesUser
          ? yield* dotfilesNotPerPerson(project, workspaceImage, ownerUserId)
          : !personLaunch && input.runtime === "boat"
            ? yield* dotfilesNotPerPerson(
                project,
                workspaceImage,
                ownerUserId,
                DOTFILES_NOT_ON_BOAT_SHARED,
              )
            : yield* resolveDotfiles(sessionId, project, workspaceImage, ownerUserId);
      // The project env store, read ONCE per fresh workspace (plan: one snapshot per launch, a
      // live workspace is never mutated). Configuration rides `env` (plaintext by contract);
      // Secrets are unsealed here — the only place Mend ever holds their plaintext — and ride
      // Sealant's transient secret channel. Only revision + NAMES are stamped on the run.
      const environment = yield* projectEnvironment.snapshot(project.id).pipe(
        Effect.mapError(
          (error) =>
            new DotfilesResolveError({
              message: `project environment could not be read: ${String(error)}`,
            }),
        ),
        report,
      );
      const sealedSecrets = yield* projectSecrets.sealedForLaunch(project.id).pipe(
        Effect.mapError(
          (error) =>
            new DotfilesResolveError({
              message: `project secrets could not be read: ${String(error)}`,
            }),
        ),
        report,
      );
      // The Access policy this launch runs under: the worktree's pin (a standby: the project's
      // own policy) less every revocation that reaches it (§7.3, §8.2). Admission is
      // fail-closed: a launch whose runtime cannot hold to it is refused before anything is
      // created, never run with less (§8.3).
      const launchPolicy = launchAccessPolicyOf(
        input.accessPolicy === undefined
          ? yield* policyStore.projectPolicy(project.id)
          : pinOrStandard(input.accessPolicy),
        yield* policyStore.revocationsForProject(project.id),
      );
      // A revoked secret reaches the workspace in no form. A Brokered one never reaches its
      // environment: only its placeholder does, and its value goes to the egress proxy alone.
      const deliverable = deliverableSecrets(sealedSecrets.secrets, launchPolicy);
      const brokeredNames = deliverable.brokered.map((secret) => secret.name);
      const admissionRefusal = accessPolicyAdmissionRefusal({
        rules: launchPolicy.rules,
        runtime: input.runtime,
        dockerInside: project.workspaceImage.services.docker,
        brokeredCount: brokeredNames.length,
        brokeredNames,
        revokesHosts: launchPolicy.revokedAll || launchPolicy.revokedHosts.length > 0,
        pairedNode: input.pairedNode ?? null,
      });
      if (admissionRefusal !== null) {
        return yield* new DotfilesResolveError({ message: admissionRefusal }).pipe(report);
      }
      const brokered = yield* brokeredForLaunch(
        deliverable.brokered,
        launchPolicy,
        secretCipher.decrypt,
      ).pipe(
        Effect.mapError((error) => new DotfilesResolveError({ message: error.message })),
        report,
      );
      const networkPolicy = launchNeedsNetworkPolicy(launchPolicy, brokered.secrets.length)
        ? networkPolicyFor({
            policy: launchPolicy,
            autoHosts: yield* restrictedAutoHosts({
              projectId: project.id,
              ownerUserId,
              // A standby serves whichever harness claims it.
              harness: input.layout === undefined ? null : shape.starts,
            }),
            mirrors: yield* configuredPolicyMirrors,
            brokered: brokered.secrets,
          })
        : null;
      const secretEnv = yield* Effect.forEach(
        deliverable.direct,
        (secret) =>
          secretCipher.decrypt(secret.sealedValue).pipe(
            Effect.map((value) => [secret.name, value] as const),
            // Named by KEY only: a broken/rotated machine key must never print a value.
            Effect.mapError(
              () =>
                new DotfilesResolveError({
                  message: `secret ${secret.name} could not be unsealed with this machine's key`,
                }),
            ),
          ),
        { concurrency: 1 },
      ).pipe(
        Effect.map((pairs) => Object.fromEntries(pairs)),
        report,
      );
      // Cluster bindings ride the same one-snapshot-per-launch read: names only — the Sealant
      // worker resolves the bound objects; Mend never sees their contents.
      const clusterBindings = yield* projectClusterBindings.snapshot(project.id).pipe(
        Effect.mapError(
          (error) =>
            new DotfilesResolveError({
              message: `project cluster bindings could not be read: ${String(error)}`,
            }),
        ),
        report,
      );
      const clusterBindingNames = clusterBindings.bindings.map(
        (binding) => `${binding.kind}/${binding.objectName}`,
      );
      const channel = yield* sessionChannelLaunchEnv(sessionId, input.launchId);
      const isPairedNode = input.pairedNode !== undefined && input.pairedNode !== null;
      const env = {
        // The harnesses' self-updaters are off for every process in the workspace, a `claude`
        // typed in a shell included, and nothing pages; a project variable of the same name wins.
        ...HARNESS_UPDATES_OFF_ENV,
        ...NO_PAGER_ENV,
        ...Object.fromEntries(
          environment.variables.map((variable) => [variable.name, variable.value] as const),
        ),
        // Every process in the workspace, with or without a session channel: launch, standby
        // and resume all create through here.
        MEND_ORIGIN: mendOrigin,
        ...channel.env,
        // A paired node keeps one image per project and removes the ones a newer image replaced;
        // sealant names images by plan, so the node learns the project only from here.
        ...(isPairedNode ? { [NODE_IMAGE_PROJECT_ENV]: project.id } : {}),
      };
      Object.assign(secretEnv, channel.secretEnv);
      // Capture mode (ADR-0002 "provisionWorkspace"): the executor mounts nothing — not the
      // store, the socket dir, the harness home, references, declared folders or linked
      // projects; it materialises the worktree's head capture and ships captures back. The
      // session token is the capture credential (one token, two names) and rides the create
      // request on the source, sealed by sealant into the boot env file.
      // The executor's own channels (§6.1, SLNT-1332): `capture.sock` and `session.sock` in a
      // control scope Mend names, bound before the executor can dial them. Where Mend serves the
      // control root and the runtime mounts one (Docker, host-vm), a capture executor reaches
      // Mend over them and not over the network, which a workspace on its own network, or
      // behind its egress proxy, cannot.
      // A worktree with no recorded runtime (made before the choice) runs on this server's
      // Docker, as `workspaceOnThisServersDocker` reads it; where Mend serves the control root
      // there is no other runtime with no name.
      const scopeRuntime = input.runtime ?? "docker";
      // Paired nodes run on the owner's PC and reach Mend over the published network session
      // channel (`MEND_SESSION_ENDPOINT`), never over this server's local Unix socket scope.
      const executorScope =
        !isPairedNode &&
        launchSockets !== null &&
        capture !== null &&
        (scopeRuntime === "docker" || scopeRuntime === "host-vm")
          ? executorScopeOf(input.launchId)
          : null;
      if (launchSockets !== null && executorScope !== null) {
        yield* launchSockets
          .bind({ scope: executorScope, launchId: input.launchId, mode: "normal" })
          .pipe(
            Effect.mapError(
              (error) =>
                new DotfilesResolveError({
                  message: `the workspace's channels to Mend could not be opened: ${error.message}`,
                }),
            ),
            report,
          );
      }
      const captureSource = yield* captureSourceFor(
        sessionId,
        channel.secretEnv,
        executorScope !== null,
      );
      if (isPairedNode && captureSource === null) {
        return yield* new DotfilesResolveError({
          message:
            "Paired nodes require capture mode and a published session channel endpoint; nothing was created.",
        }).pipe(report);
      }
      const unbindScope =
        launchSockets === null || executorScope === null
          ? Effect.void
          : launchSockets.unbind(executorScope);
      // On Docker the workspace's processes reach the session channel through its socket
      // (a host VM's sealantd hands them a loopback endpoint of its own instead).
      const workspaceEnv =
        executorScope !== null && scopeRuntime === "docker"
          ? { ...env, MEND_SESSION_SOCKET: WORKSPACE_SESSION_SOCKET }
          : env;
      // The first three mounts are the store, the socket dir and the harness home — never
      // user-facing; anything past them is a reference, a declared folder or a linked project.
      if (captureSource !== null && workspaceMounts.length > 3) {
        yield* Effect.logInfo(
          "session engine: capture mode · host mounts not applied · references, folders and linked projects stay on this machine",
        ).pipe(Effect.annotateLogs({ sessionId, mounts: workspaceMounts.length }));
      }
      const environmentManifest = {
        environmentRevision: environment.revision,
        environmentVariableNames: environment.variables.map((variable) => variable.name),
        secretRevision: sealedSecrets.revision,
        secretNames: sealedSecrets.secrets.map((secret) => secret.name),
        clusterBindingRevision: clusterBindings.revision,
        clusterBindingNames,
        clusterServiceAccount: clusterBindings.serviceAccount,
      };
      return {
        selectedReferences,
        declaredMounts,
        linkedProjects,
        workspaceMounts,
        workspaceImage,
        personLaunch,
        dotfilesRepository,
        dotfilesSnapshotSha,
        dotfilesArchives,
        dotfilesNotApplied,
        launchPolicy,
        brokered,
        networkPolicy,
        secretEnv,
        clusterBindings,
        clusterBindingNames,
        scopeRuntime,
        executorScope,
        captureSource,
        unbindScope,
        workspaceEnv,
        environmentManifest,
        repository,
      };
    });

    /**
     * A person launch's capture owner map (docs/adr/0016, decision 8): every person prepare may
     * make, and the change's owner (the owner of the worktree's first session) for the
     * worktree. Built only where the platform can hand it over.
     */
    const captureOwnerMapOf = Effect.fnUntraced(function* (
      layout: Extract<LaunchLayout, { readonly layout: "person" }>,
      worktreeId: WorktreeId,
    ) {
      const people = [layout.launcher, ...layout.members];
      const first = (yield* sessions.listForWorktree(worktreeId))
        .filter((member) => member.ownerUserId !== null)
        .toSorted((a, b) => a.createdAt.getTime() - b.createdAt.getTime())[0];
      const owner =
        first?.ownerUserId === undefined || first.ownerUserId === null
          ? layout.launcher
          : (people.find((person) => person.accountId === first.ownerUserId) ??
            (yield* harnessLayouts
              .ensureIdentity(first.ownerUserId)
              .pipe(Effect.orElseSucceed(() => layout.launcher))));
      return {
        gid: MEND_GROUP.gid,
        worktreeUid: owner.uid,
        people: people.map((person) => ({ id: person.accountId, uid: person.uid })),
      } satisfies CaptureOwnerMap;
    });

    return WorkspaceLaunchInputs.of({ resolveLaunchInputs, captureOwnerMapOf });
  });
  static readonly layerNoDeps: Layer.Layer<
    WorkspaceLaunchInputs,
    never,
    | PersonDotfiles
    | SkillsRepo
    | ReferencesRepo
    | AccessPolicyStore
    | ProjectEnvironmentRepo
    | ProjectSecretsRepo
    | ProjectClusterBindingsRepo
    | SecretCipher
    | PersonLayoutPlatform
    | SessionPrincipals
    | CaptureLaunchSetup
    | ExecutorWiring
    | LinkedProjects
    | LinuxIdentitiesRepo
    | SessionListsRepo
    | ProjectRepositories
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    WorkspaceLaunchInputs,
    never,
    | SkillsRepo
    | ReferencesRepo
    | AccessPolicyStore
    | ProjectEnvironmentRepo
    | ProjectSecretsRepo
    | ProjectClusterBindingsRepo
    | SecretCipher
    | PersonLayoutPlatform
    | SealantPlatformServices
    | WorktreesRepo
    | ProjectMountsRepo
    | ProjectLinksRepo
    | FoldersRepo
    | UserGitAuthorRepo
    | SessionChannelTokensRepo
    | SourcePolicy
    | InstanceRolesRepo
    | CaptureDrainPolicy
    | ResourceRuntime
    | HarnessLayoutConfig
    | UserDotfilesRepo
    | DotfilesStore
    | DotfilesCloner
    | SetupRunsRepo
    | McpServersRepo
    | DopplerRepo
    | HotWorkspacesRepo
    | SessionRepository
    | UserAgentLoginsRepo
    | (
        | SessionListsRepo
        | SessionScopeRegistry
        | DeploymentConfig
        | OrganizationSettingsRepo
        | CaptureRuntime
        | NetworkConfig
      )
    | OrganizationMembersRepo
    | LinuxIdentitiesRepo
    | SessionLaunchRecordsRepo
    | SessionLifecycleRepo
    | SessionCaptureDrainsRepo
    | SessionExecutorEvidenceRepo
    | SessionExecutorsRepo
    | SessionsRepo
    | ProjectsRepo
    | ProjectRepositories
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(
      Layer.provide(
        Layer.mergeAll(
          LinkedProjects.layer,
          PersonDotfiles.layer,
          ExecutorWiring.layer,
          CaptureLaunchSetup.layer,
          SessionPrincipals.layer,
        ),
      ),
    ),
  );
}
