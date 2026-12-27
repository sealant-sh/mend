import {
  BoatKeysRepo,
  type HarnessLayoutsRepo,
  type SkillsRepo,
  type ReferencesRepo,
  type ProjectEnvironmentRepo,
  type ProjectSecretsRepo,
  type ProjectClusterBindingsRepo,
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
  type SessionsRepo,
  type OrganizationSettingsRepo,
  type SessionHistoryRepo,
  type AgentMemoryRepo,
  type SessionProcessesRepo,
  type SessionProcessObservationsRepo,
  type OrganizationMembersRepo,
  type ExecutorRetirementsRepo,
  type LinuxIdentitiesRepo,
  type SharedConversationsRepo,
  type AgentMemoryHomesRepo,
  type CaptureRetentionRepo,
  type SessionListsRepo,
  type SessionLaunchRecordsRepo,
  type SessionLifecycleRepo,
  type SessionExecutorsRepo,
  type SessionCaptureDrainsRepo,
  type SessionExecutorEvidenceRepo,
} from "@mend/db";
import { workspaceImagePackages } from "@mend/domain";
import {
  linuxHomeOf,
  MEND_GROUP,
  boatFailureLogLine,
  boatProblemText,
  type RemoteSsh,
  SessionReferenceMount,
  SessionExtraMount,
  type LinuxIdentity,
} from "@mend/domain/workbench";
import { type NetworkConfig } from "@mend/network";
import {
  type LoginProvider,
  SealantPlatformError,
  PersonLayoutPlatform,
  type WorkspaceRef,
  type SealantPlatformServices,
  SealantWorkspaceAccess,
  SealantWorkspaces,
} from "@mend/sealant";
import {
  worktreesRootOf,
  worktreePathOf,
  type SecretCipher,
  type SourcePolicy,
  type DotfilesStore,
  type DeploymentConfig,
} from "@mend/store";
import { type WorkspaceCredentialsOptions, type CreateOptions } from "@sealant/sdk";
import { Effect, Result, Context, Layer } from "effect";

import {
  brokeredSecretsFor,
  revocationsToCarry,
  type AccessPolicyStore,
} from "../../access-policy.ts";
import { type CaptureDrainPolicy, type CaptureRuntime } from "../../capture-runtime.ts";
import {
  DotfilesResolveError,
  type ResolvedDotfilesArchive,
  type DotfilesCloner,
} from "../../dotfiles.ts";
import {
  SHARED_AS_BEFORE,
  layoutRefused,
  loginNeedOf,
  withoutLaunchRefusedLogin,
  sharedHomeKeyRefusal,
  nextCreateAttempts,
  personCreateAttempts,
  createLoginRefusal,
  type HarnessLayoutConfig,
} from "../../harness-layout-steps.ts";
import { type ResourceRuntime } from "../../resources/runtime.ts";
import { type SessionRepository } from "../../session-repository.ts";
import { type SessionLaunchSetupError } from "../errors.ts";
import { ExecutorLayouts } from "../executors/layouts.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { type LaunchRefusedError, type LaunchStepFailedError } from "../refusals.ts";
import { type SessionScopeRegistry } from "../session-scope-registry.ts";
import { ExecutorPrep } from "./executor-prep.ts";
import {
  boatProblemOf,
  standbyOwnerMapOf,
  withDotfilesNotApplied,
  linkedProjectMountPath,
  type ProvisionWorkspaceInput,
  reportFailuresTo,
} from "./workspace-inputs.ts";
import { WorkspaceLaunchInputs } from "./workspace-launch-inputs.ts";

/** A session's workspace created from its launch inputs, on the owner's credentials where the launch needs them, and its executor prepared. */
export interface WorkspaceCreatesShape {
  readonly provisionWorkspace: (input: ProvisionWorkspaceInput) => Effect.Effect<
    {
      workspace: WorkspaceRef;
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
      boatKey: "person" | "server" | "organization" | null;
      setupSkippedFrom: number | null;
      executorLayout: "person" | "shared";
      layoutFallback: string | null;
      remoteSsh: "owner" | "unbound" | "not-taken";
      createdWith: undefined;
      opencodeRestored: readonly LinuxIdentity[];
      environmentManifest: {
        environmentRevision: number;
        environmentVariableNames: string[];
        secretRevision: number;
        secretNames: string[];
        clusterBindingRevision: number;
        clusterBindingNames: string[];
        clusterServiceAccount: string | null;
      };
      dotfiles: {
        repository: { url: string; ref: string | null } | null;
        snapshotSha: string | null;
        notApplied: readonly {
          readonly source: "repository" | "snapshot";
          readonly reason: string;
        }[];
      };
      personDotfiles: ResolvedDotfilesArchive[];
      referenceMounts: SessionReferenceMount[];
      extraMounts: SessionExtraMount[];
    },
    | LaunchRefusedError
    | SealantPlatformError
    | DotfilesResolveError
    | SessionLaunchSetupError
    | LaunchStepFailedError
  >;
}

/** A session's workspace created from its launch inputs, on the owner's credentials where the launch needs them, and its executor prepared. */
export class WorkspaceCreates extends Context.Service<WorkspaceCreates, WorkspaceCreatesShape>()(
  "@mend/sessions/engine/provisioning/WorkspaceCreates",
) {
  static readonly make: Effect.Effect<
    WorkspaceCreatesShape,
    never,
    | ExecutorPrep
    | SealantPlatformServices
    | BoatKeysRepo
    | PersonLayoutPlatform
    | ExecutorLayouts
    | WorkspaceLaunchInputs
  > = Effect.gen(function* () {
    const { prepareExecutor } = yield* ExecutorPrep;
    const sealantWorkspaces = yield* SealantWorkspaces;
    const sealantWorkspaceAccess = yield* SealantWorkspaceAccess;
    const boatKeys = yield* BoatKeysRepo;
    const personPlatform = yield* PersonLayoutPlatform;
    const { layoutSteps } = yield* ExecutorLayouts;
    const { resolveLaunchInputs, captureOwnerMapOf } = yield* WorkspaceLaunchInputs;

    const provisionWorkspace = Effect.fn("SessionEngine.provisionWorkspace")(function* (
      input: ProvisionWorkspaceInput,
    ) {
      const { project, sessionId, shape, ownerUserId } = input;
      // The project's own image. What a runtime can run is sealant's to say: it refuses a create
      // it cannot run, before anything is reserved (sealant#633).
      // The Boat account this workspace runs in and is billed to, for its whole life: the
      // owner's own key in the organization (SLNT-797), else the organization's (SLNT-790), else
      // none (the server's). A standby asks as its owner, the person whose launch claims it.
      const pairedNode = input.pairedNode ?? null;
      const boatKey =
        pairedNode === null && input.runtime === "boat"
          ? yield* boatKeys.launchKey(project.organizationId, ownerUserId)
          : null;
      const boatAccountId = boatKey?.sealantBoatAccountId ?? null;
      const launchLayout = input.layout?.launch ?? input.standbyPerson ?? SHARED_AS_BEFORE;
      const report = reportFailuresTo(input.onFailure);
      const {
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
      } = yield* resolveLaunchInputs(input, report);
      // The capture owner map of a person launch (docs/adr/0016, decision 8), on its capture
      // source: sealantd restores each person's saved directory as theirs and the worktree to
      // the group. A shared launch sends none, and builds or reads nothing for one.
      const ownerMap =
        input.standbyPerson !== undefined
          ? standbyOwnerMapOf(input.standbyPerson.launcher)
          : launchLayout.layout === "person" && input.layout !== undefined
            ? yield* captureOwnerMapOf(launchLayout, input.layout.worktreeId)
            : null;
      const withLayoutOptions = (options: CreateOptions): CreateOptions =>
        ownerMap === null ? options : personPlatform.withOwnerMap(options, ownerMap);
      // A person launch's logins go into the launcher's own home, never `$HOME` and the
      // environment (docs/adr/0016, decision 5): decided by the layout alone, and a person
      // launch that could not send it is refused rather than run with the logins elsewhere.
      const credentialsHome =
        launchLayout.layout === "person"
          ? {
              path: linuxHomeOf(launchLayout.launcher),
              uid: launchLayout.launcher.uid,
              gid: MEND_GROUP.gid,
            }
          : undefined;
      // Remote-SSH is the launcher's (decision 10): the person whose launch started this
      // workspace, this create's (after it stops, whoever launches the next one; not the
      // worktree's first session's owner). The create is made as their Sealant user, so sealant's
      // gateway admits them and nobody else, and runs the session as their own user, the uid of
      // their `credentialsHome` (Mend names none), which prepare makes. sealant checks it against
      // the person their Sealant user is bound to (bound here, once); without that binding the
      // create asks nothing and Remote-SSH stays root, said on the line. A fallback to one shared
      // home sets it back to root (`settlePrepare`).
      const sshOwnerAnswer =
        credentialsHome !== undefined && launchLayout.layout === "person"
          ? yield* personPlatform.sshAsOwnerFor({
              accountId: launchLayout.launcher.accountId,
              uid: launchLayout.launcher.uid,
              home: credentialsHome.path,
            })
          : ("not-taken" as const);
      const sshAsOwner = sshOwnerAnswer === "yes";
      if (credentialsHome !== undefined && input.createKey === undefined) {
        return yield* layoutRefused(
          "This launch runs each person as their own user and has no create key to send the launcher's home with, so nothing was created.",
        );
      }
      let createAsked = false;
      const createWorkspace = (credentials: WorkspaceCredentialsOptions | undefined) =>
        Effect.suspend(() => {
          if (createAsked || input.createKey === undefined) return Effect.void;
          createAsked = true;
          return input.createKey.onAsking;
        }).pipe(
          Effect.andThen(
            sealantWorkspaces.createWorkspace(
              withLayoutOptions({
                ...(pairedNode !== null
                  ? {
                      runtime: "paired-node" as const,
                      nodeId: pairedNode.nodeId,
                      nodeRuntime: pairedNode.runtime,
                      ...(pairedNode.scope === "organization" && pairedNode.organizationId != null
                        ? { nodeOrganizationId: pairedNode.organizationId }
                        : {}),
                    }
                  : input.runtime === null
                    ? {}
                    : { runtime: input.runtime }),
                ...(boatAccountId === null ? {} : { boatAccountId }),
                ...(input.resources === undefined ? {} : { resources: input.resources }),
                // Standby (ADR-0001, sealantd ADR-0014): the ROOT is mounted, hidden; /workspace/repo
                // does not exist until the launch binds it to one worktree. Neither Docker nor
                // Kubernetes can add a mount later, and this is what lets a pooled workspace serve
                // any worktree of the project. Capture (ADR-0002): no mounts at all.
                ...(captureSource === null
                  ? {
                      source: { kind: "standby", rootPath: worktreesRootOf(repository.storePath) },
                      ...(workspaceMounts.length === 0 ? {} : { mounts: workspaceMounts }),
                    }
                  : captureSource),
                harness: shape.harness,
                name: `mend-${sessionId.slice(0, 8)}`,
                ...(workspaceImage.mode === "custom"
                  ? { baseImage: workspaceImage.baseImage }
                  : { os: workspaceImage.os }),
                ...(workspaceImage.mode === "family" && workspaceImage.shell !== "bash"
                  ? { shell: workspaceImage.shell }
                  : {}),
                ...(dotfilesArchives.length === 0 || personLaunch
                  ? {}
                  : {
                      dotfiles: {
                        archives: dotfilesArchives.map((archive) => ({
                          data: archive.data,
                          manager: archive.manager,
                          bootstrap: archive.bootstrap,
                        })),
                      },
                    }),
                packages: workspaceImagePackages(workspaceImage),
                services: workspaceImage.services,
                env: workspaceEnv,
                ...(Object.keys(secretEnv).length === 0 ? {} : { secretEnv }),
                ...(executorScope === null
                  ? {}
                  : {
                      controlScope: executorScope,
                      ...(scopeRuntime === "docker"
                        ? { executorSockets: { capture: true, session: true } }
                        : {}),
                    }),
                // Access policies (§8.4): only when the policy needs the workspace's egress
                // proxy, so a Standard launch is created exactly as before.
                ...(networkPolicy === null ? {} : { networkPolicy }),
                ...(brokered.secrets.length === 0
                  ? {}
                  : {
                      brokeredSecrets: brokeredSecretsFor(brokered.secrets),
                      brokeredSecretValues: brokered.values,
                    }),
                // Cluster bindings (and the Docker service above) pass through unconditionally — no
                // Mend-side capability pre-check. The platform validates at create: a runtime that
                // cannot serve them refuses synchronously with a stable code
                // (`runtime-env-references-unsupported`, `workspace-docker-unsupported`), mapped to
                // a readable refusal below.
                ...(clusterBindings.bindings.length === 0
                  ? {}
                  : {
                      envFrom: clusterBindings.bindings.map((binding) => ({
                        kind: binding.kind,
                        name: binding.objectName,
                      })),
                    }),
                ...(clusterBindings.serviceAccount === null
                  ? {}
                  : { kubernetes: { serviceAccountName: clusterBindings.serviceAccount } }),
                // Belt for every path that forgets to stop: the platform reaper.
                ttl: "12h",
                // Requires the platform at 0.7.1+ (sealant#114): 0.7.0 dropped every
                // mount create that carried credentials at the worker's blueprint parse.
                ...(credentials === undefined ? {} : { credentials }),
              }),
              input.createKey === undefined
                ? undefined
                : {
                    idempotencyKey: input.createKey.key,
                    launchId: input.launchId,
                    ...(credentialsHome === undefined ? {} : { credentialsHome }),
                    ...(sshAsOwner ? { sshAsOwner: true as const } : {}),
                  },
              input.watchCreate,
            ),
          ),
        );
      // The attempt the create answered: what the launcher's home holds in a person launch.
      let createdWith: WorkspaceCredentialsOptions | undefined = undefined;
      // Logins no launch carries (a Claude key): a person launch's first process puts them.
      const deferred = new Set<LoginProvider>();
      // The logins a person launch may not start without; a shared launch steps down past any.
      const needed = credentialsHome === undefined ? [] : loginNeedOf(shape.starts).required;
      const createWithCredentialFallback = (
        attempts: ReadonlyArray<WorkspaceCredentialsOptions | undefined>,
      ): Effect.Effect<WorkspaceRef, SealantPlatformError> => {
        const [credentials, ...remaining] = attempts;
        /** The ladder's next attempt after sealant refused this one, or the refusal. */
        const afterRefusal = (error: SealantPlatformError) => {
          const without =
            credentialsHome === undefined ? null : withoutLaunchRefusedLogin(error, attempts);
          if (without !== null) {
            deferred.add(without.provider);
            return createWithCredentialFallback(without.attempts);
          }
          // A shared launch's own Claude login that is a key is refused, never stepped past.
          const next =
            credentialsHome === undefined && sharedHomeKeyRefusal(error, shape.starts) !== null
              ? null
              : nextCreateAttempts(error, remaining, needed);
          if (next === null) return Effect.fail(error);
          return Effect.logWarning("session engine: retrying with fewer connected accounts").pipe(
            Effect.annotateLogs({ sessionId, error: error.message }),
            Effect.andThen(createWithCredentialFallback(next)),
          );
        };
        return createWorkspace(credentials).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              createdWith = credentials;
            }),
          ),
          Effect.catch(afterRefusal),
        );
      };
      // A missing harness account must not discard a valid GitHub account (and vice versa).
      // Try the complete identity first, then each useful subset before interactive auth. A
      // person launch never steps below its harness's own login (docs/adr/0016, decision 5):
      // sealant refusing that account refuses the launch, in a join's words, before anything runs.
      const workspace = yield* createWithCredentialFallback(
        credentialsHome === undefined
          ? shape.credentialAttempts
          : personCreateAttempts(shape.credentialAttempts, shape.starts),
      ).pipe(
        // No executor exists to dial them: the scope's sockets close with the create, however it
        // ended.
        Effect.onError(() => unbindScope),
        Effect.mapError((error) =>
          credentialsHome === undefined
            ? (sharedHomeKeyRefusal(error, shape.starts) ?? error)
            : (createLoginRefusal(error, shape.starts) ?? error),
        ),
        // The platform's typed code IS Mend's capability check (a config flag could lie): the
        // workspace runtime refused the request synchronously — no workspace exists, no build
        // queued. Restate it naming what was refused, observationally.
        // Boat's refusals, and sealant's refusals of a Boat workspace before anything ran, in the
        // words of the one table (SLNT-793): what happened, who can fix it, what to do. Boat's own
        // code and request id go to the log, never to the session.
        Effect.tapError((error) =>
          !(error instanceof SealantPlatformError) || error.boat === undefined
            ? Effect.void
            : Effect.logWarning(
                `session engine: ${boatFailureLogLine(error.boat)} · session ${sessionId} · ${boatAccountId === null ? "server's Boat key" : `${boatKey?.decidedBy === "person" ? "its owner's own" : "organization's"} Boat key, Sealant account ${boatAccountId}`}`,
              ),
        ),
        Effect.mapError((error) => {
          if (!(error instanceof SealantPlatformError)) return error;
          const problem = input.runtime === "boat" ? boatProblemOf(error) : null;
          if (problem !== null) {
            return new SealantPlatformError({
              code: error.code,
              status: error.status,
              cause: error.cause,
              ...(error.provider === undefined ? {} : { provider: error.provider }),
              ...(error.boat === undefined ? {} : { boat: error.boat }),
              // Whose key decided, as the session records it (`Session.boatKey`).
              message: boatProblemText(problem, {
                holder: boatKey?.decidedBy ?? "server",
                place: "launch",
              }),
            });
          }
          if (error.code === "runtime-env-references-unsupported") {
            return new SealantPlatformError({
              code: error.code,
              status: error.status,
              cause: error.cause,
              message:
                `launch refused · ${clusterBindingNames.join(", ")}` +
                (clusterBindings.serviceAccount === null
                  ? ""
                  : ` · service account ${clusterBindings.serviceAccount}`) +
                " · cluster bindings do not resolve on this deployment's workspace runtime — remove them in project setup to launch here",
            });
          }
          if (error.code === "workspace-docker-unsupported") {
            return new SealantPlatformError({
              code: error.code,
              status: error.status,
              cause: error.cause,
              message: `launch refused · Docker · ${error.message}`,
            });
          }
          return error;
        }),
        // A person launch refused for its owner map (sealant#333): Mend's words, the image's
        // answer recorded, the worktree as the ADR says (docs/adr/0016, decisions 13 and 14).
        Effect.catch((error) =>
          launchLayout.layout === "person" && error instanceof SealantPlatformError
            ? layoutSteps
                .refusedOwnerMap({ layout: launchLayout, launchId: input.launchId, error })
                .pipe(Effect.flatMap((mapped) => Effect.fail(mapped ?? error)))
            : Effect.fail(error),
        ),
        report,
        Effect.onInterrupt(() =>
          input.onFailure("workspace provisioning was interrupted").pipe(
            Effect.ignore({
              log: "Warn",
              message: "session engine: a provisioning failure was not reported",
            }),
          ),
        ),
      );
      if (input.onCreated !== undefined) yield* input.onCreated(workspace);
      // The organization's revocations, held by sealant per workspace, before anything runs in
      // this one (§7.3): a revoked host stays refused and `all` takes even the automatic hosts.
      // A workspace that could not be told, or whose proxy would only hear it at its next start,
      // is not used: the launch is refused rather than run with what was revoked.
      const carried = revocationsToCarry(launchPolicy);
      if (carried !== null) {
        const refuseRevocation = (message: string) =>
          (input.abandon === undefined
            ? sealantWorkspaces.stopWorkspace(workspace.id).pipe(
                Effect.ignore({
                  log: "Warn",
                  message: "session engine: stop workspace failed; skipped",
                }),
              )
            : input.abandon(workspace, message)
          ).pipe(Effect.andThen(Effect.fail(new DotfilesResolveError({ message }))), report);
        const answer = yield* sealantWorkspaceAccess
          .revokeAccess(workspace.id, carried)
          .pipe(Effect.result);
        if (Result.isFailure(answer)) {
          return yield* refuseRevocation(
            `The organization's revocations could not be given to this workspace, so it was not used: ${answer.failure.message}`,
          );
        }
        if (answer.success.enforcement === "next-start") {
          return yield* refuseRevocation(
            "The organization's revocations would reach this workspace only at its next start, so it was not used.",
          );
        }
      }
      // A capture-mode standby admits no writer until it is claimed (review 2026-09-28 e2e9
      // F-B, sealantd#121): an exec clears sealantd's unclaimed marker, and a standby that ran
      // one reads as holding a session's work — a failed replan wedged its launch and a pool
      // shrink never released it. Its setup commands and tools run at claim, after the replan.
      const prepared =
        input.deferPreparation === true
          ? null
          : yield* prepareExecutor({
              sessionId,
              purpose: input.purpose ?? null,
              workspace,
              workspaceImage,
              captured: captureSource !== null,
              restoredFrom: input.restoredFrom ?? null,
              onFailure: input.onFailure,
              ...(input.abandon === undefined ? {} : { abandon: input.abandon }),
              ...(input.warmHarness === undefined ? {} : { warmHarness: input.warmHarness }),
              ...(input.layout === undefined ||
              (launchLayout.layout === "shared" && !launchLayout.recorded)
                ? {}
                : {
                    layout: {
                      launch: launchLayout,
                      launchId: input.launchId,
                      worktreeId: input.layout.worktreeId,
                      fallback: {
                        credentials: createdWith,
                        asked: shape.credentialAttempts[0],
                        deferred: [...deferred],
                        harness: input.warmHarness ?? null,
                        dotfiles: dotfilesArchives.map((archive) => ({
                          data: archive.data,
                          manager: archive.manager,
                          bootstrap: archive.bootstrap,
                        })),
                      },
                    },
                  }),
            });
      const remoteSsh: RemoteSsh = sshOwnerAnswer === "yes" ? "owner" : sshOwnerAnswer;
      return {
        workspace,
        workspaceImage,
        /** Which Boat key the workspace was created on; null off Boat. */
        boatKey: boatKey?.decidedBy ?? null,
        /** The capture the setup commands were skipped for (`prepareExecutor`); null when they ran. */
        setupSkippedFrom: prepared?.setupSkippedFrom ?? null,
        /** What prepare found the executor runs (docs/adr/0016); a standby's is `shared`. */
        executorLayout: prepared?.layout ?? ("shared" as const),
        /** Why a person prediction fell back to shared, for the session line. */
        layoutFallback: prepared?.fallback ?? null,
        /**
         * Who Remote-SSH runs as (docs/adr/0016, decision 10): the launcher's own user, or root
         * for its reason. Kept on a standby (`HotWorkspace.remoteSsh`) for its claim.
         */
        remoteSsh,
        /**
         * The logins the create wrote, the ladder's answered attempt: a person standby's claim
         * takes them as its launcher's home's (`standbyLogins`).
         */
        createdWith,
        /** People whose restored opencode database prepare found (decision 8a). */
        opencodeRestored: prepared?.opencode ?? [],
        environmentManifest,
        dotfiles: {
          repository:
            dotfilesRepository === null
              ? null
              : { url: dotfilesRepository.url, ref: dotfilesRepository.ref },
          snapshotSha: dotfilesSnapshotSha,
          // Decision 1's fallback to `/root` applies no dotfiles: each source says why.
          notApplied: withDotfilesNotApplied(
            dotfilesNotApplied,
            { repository: dotfilesRepository, snapshotSha: dotfilesSnapshotSha },
            prepared?.dotfilesNotApplied ?? null,
          ),
        },
        /**
         * A person launch's dotfiles, applied as the launcher once prepare has made them
         * (`deliverToPerson`), never at boot; empty where the platform cannot (docs/adr/0016).
         */
        personDotfiles: personLaunch ? dotfilesArchives : [],
        referenceMounts: selectedReferences.map(
          (reference) =>
            new SessionReferenceMount({
              name: reference.name,
              mountPath: `/workspace/ref/${reference.name}`,
              sha: reference.headSha,
            }),
        ),
        extraMounts: [
          ...declaredMounts.map(
            (mount) =>
              new SessionExtraMount({
                name: mount.name,
                hostPath: mount.hostPath,
                mountPath: `/workspace/home/${mount.name}`,
                readOnly: mount.readOnly,
              }),
          ),
          // A linked project rides as a read-write extra mount on the record: what the agent
          // could change, and where — the linked project's own worktree. A capture executor
          // mounts nothing, so nothing is recorded there (docs/adr/0011 "Linked projects"):
          // the record and the agent's note name only what the workspace holds.
          ...(captureSource !== null
            ? []
            : linkedProjects.map(
                ({ link, repository: linkedRepository }) =>
                  new SessionExtraMount({
                    name: `repos/${link.name}`,
                    hostPath: worktreePathOf(linkedRepository.storePath, link.worktreeName),
                    mountPath: linkedProjectMountPath(link.name),
                    readOnly: false,
                  }),
              )),
        ],
      };
    });

    return WorkspaceCreates.of({ provisionWorkspace });
  });
  static readonly layerNoDeps: Layer.Layer<
    WorkspaceCreates,
    never,
    | ExecutorPrep
    | SealantPlatformServices
    | BoatKeysRepo
    | PersonLayoutPlatform
    | ExecutorLayouts
    | WorkspaceLaunchInputs
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    WorkspaceCreates,
    never,
    | SealantPlatformServices
    | BoatKeysRepo
    | PersonLayoutPlatform
    | SkillsRepo
    | ReferencesRepo
    | AccessPolicyStore
    | ProjectEnvironmentRepo
    | ProjectSecretsRepo
    | ProjectClusterBindingsRepo
    | SecretCipher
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
    | SessionScopeRegistry
    | DeploymentConfig
    | OrganizationSettingsRepo
    | CaptureRuntime
    | NetworkConfig
    | OrganizationMembersRepo
    | ExecutorRetirementsRepo
    | HarnessLayoutsRepo
    | LinuxIdentitiesRepo
    | SharedConversationsRepo
    | AgentMemoryRepo
    | AgentMemoryHomesRepo
    | SessionHistoryRepo
    | CaptureRetentionRepo
    | SessionListsRepo
    | SessionLaunchRecordsRepo
    | SessionLifecycleRepo
    | SessionsRepo
    | SessionExecutorsRepo
    | SessionCaptureDrainsRepo
    | SessionExecutorEvidenceRepo
    | ProjectsRepo
    | SessionProcessesRepo
    | SessionProcessObservationsRepo
    | ProjectRepositories
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(
      Layer.provide(
        Layer.mergeAll(WorkspaceLaunchInputs.layer, ExecutorLayouts.layer, ExecutorPrep.layer),
      ),
    ),
  );
}
