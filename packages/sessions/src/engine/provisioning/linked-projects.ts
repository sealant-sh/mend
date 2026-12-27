import {
  ReferencesRepo,
  ProjectMountsRepo,
  FoldersRepo,
  ProjectLinksRepo,
  OrganizationMembersRepo,
  ProjectRepositories,
  ProjectsRepo,
  WorktreesRepo,
  type SessionsRepo,
  type OrganizationSettingsRepo,
} from "@mend/db";
import {
  type Project,
  type ProjectRepository,
  type ProjectLink,
  canUseLink,
} from "@mend/domain/workbench";
import { type NetworkConfig } from "@mend/network";
import {
  SealantPlatformError,
  type WorkspaceRef,
  type SealantPlatformServices,
  SealantWorkspaces,
} from "@mend/sealant";
import { pathExists, refuseRemoteCredentials, type DeploymentConfig } from "@mend/store";
import { Effect, Context, Layer } from "effect";

import { type CaptureRuntime } from "../../capture-runtime.ts";
import { DotfilesResolveError } from "../../dotfiles.ts";
import { memoizedLayer } from "../memoized-layer.ts";
import { SessionPrincipals } from "../principals.ts";
import { type SessionScopeRegistry } from "../session-scope-registry.ts";
import { linkedProjectMountPath } from "./workspace-inputs.ts";

/** A link the session's owner may use, with its project and that project's first repository. */
export interface ResolvedLink {
  readonly link: ProjectLink;
  readonly linked: Project;
  readonly repository: ProjectRepository;
}

/** The projects and folders mounted beside a session's own (ADR-0001): resolved, refused when they may not ride along, and bound in a live workspace. */
export interface LinkedProjectsShape {
  /**
   * The one gate in front of what a co-located workspace mounts (docs/GIT-ACCESS.md,
   * "Credentials in repository URLs"): the project's store, every selected reference and every
   * linked project's store, git config included, must hold no login, token or include, or the
   * caller is refused with the message a person may read, the commands in the server log.
   * Every path that hands a workspace a worktree calls it before it does: a new workspace
   * (`provisionWorkspace`: a launch, a resume, a join, a standby warming), the claim of a
   * standby at provision, and the adoption of a claimed standby at launch (review 6 of
   * mend#640). Capture mode mounts none of them: it passes.
   */
  readonly refuseWorkspaceRepositories: (
    project: Project,
    ownerUserId: string | null,
  ) => Effect.Effect<void, DotfilesResolveError>;
  /**
   * Bind every linked project's worktree at its mount path (ADR-0001). Best-effort per
   * link: a worktree that no longer exists leaves that path unbound and a warning, never a
   * failed launch — the session's own repository is unaffected.
   */
  readonly bindLinkedProjects: (
    workspace: WorkspaceRef,
    project: Project,
    ownerUserId: string | null,
  ) => Effect.Effect<void>;
  /**
   * What mounts at `/workspace/home/<name>`: the operator's host mounts, then the organization
   * folders the project selected (docs/adr/0003-organizations-and-tenancy.md). Both share one
   * shape; a folder's host path is its directory in the store.
   */
  readonly declaredMountsOf: (
    project: Project,
  ) => Effect.Effect<{ name: string; hostPath: string; readOnly: boolean }[]>;
  /**
   * The project's links with their projects, as the session owner may use them
   * (docs/adr/0003): a link to a vanished project, a project in another organization, or one
   * the owner cannot see (a teammate's private project, say) is skipped with a warning, and
   * the session runs without that mount. Checked at every provision, claim and restore, so
   * access that changed after the link was made is honored.
   */
  readonly resolveLinkedProjects: (
    project: Project,
    ownerUserId: string | null,
  ) => Effect.Effect<ResolvedLink[]>;
}

/** The projects and folders mounted beside a session's own (ADR-0001): resolved, refused when they may not ride along, and bound in a live workspace. */
export class LinkedProjects extends Context.Service<LinkedProjects, LinkedProjectsShape>()(
  "@mend/sessions/engine/provisioning/LinkedProjects",
) {
  static readonly make: Effect.Effect<
    LinkedProjectsShape,
    never,
    | SealantPlatformServices
    | WorktreesRepo
    | ReferencesRepo
    | ProjectMountsRepo
    | ProjectLinksRepo
    | FoldersRepo
    | SessionPrincipals
    | OrganizationMembersRepo
    | ProjectsRepo
    | ProjectRepositories
  > = Effect.gen(function* () {
    const sealantWorkspaces = yield* SealantWorkspaces;
    const projects = yield* ProjectsRepo;
    const projectRepositories = yield* ProjectRepositories;
    const worktreesRepo = yield* WorktreesRepo;
    const references = yield* ReferencesRepo;
    const projectMounts = yield* ProjectMountsRepo;
    const projectLinks = yield* ProjectLinksRepo;
    const organizations = yield* OrganizationMembersRepo;
    const foldersRepo = yield* FoldersRepo;
    const { captureStoreOn } = yield* SessionPrincipals;

    /**
     * What mounts at `/workspace/home/<name>`: the operator's host mounts, then the organization
     * folders the project selected (docs/adr/0003-organizations-and-tenancy.md). Both share one
     * shape; a folder's host path is its directory in the store.
     */
    const declaredMountsOf = Effect.fnUntraced(function* (project: Project) {
      const hostMounts = yield* projectMounts
        .listForProject(project.id)
        .pipe(Effect.orElseSucceed(() => []));
      const selectedFolders = yield* foldersRepo
        .listForProject(project.id)
        .pipe(Effect.orElseSucceed(() => []));
      return [
        ...hostMounts.map((mount) => ({
          name: mount.name,
          hostPath: mount.hostPath,
          readOnly: mount.readOnly,
        })),
        ...selectedFolders.map(({ folder, selection }) => ({
          name: selection.name,
          hostPath: folder.path,
          readOnly: selection.readOnly,
        })),
      ];
    });

    /**
     * The one gate in front of what a co-located workspace mounts (docs/GIT-ACCESS.md,
     * "Credentials in repository URLs"): the project's store, every selected reference and every
     * linked project's store, git config included, must hold no login, token or include, or the
     * caller is refused with the message a person may read, the commands in the server log.
     * Every path that hands a workspace a worktree calls it before it does: a new workspace
     * (`provisionWorkspace`: a launch, a resume, a join, a standby warming), the claim of a
     * standby at provision, and the adoption of a claimed standby at launch (review 6 of
     * mend#640). Capture mode mounts none of them: it passes.
     */
    const refuseWorkspaceRepositories = Effect.fnUntraced(function* (
      project: Project,
      ownerUserId: string | null,
    ) {
      if (captureStoreOn) return;
      // A read that fails ends the provision before anything is mounted: a reference or a linked
      // project this could not list is never mounted unchecked (fail closed). Both reads are typed
      // infallible, so a database failure arrives as a defect and fails the request.
      const selectedReferences = yield* references.listForProject(project.id);
      yield* projectLinks.listForProject(project.id);
      const linkedProjects = yield* resolveLinkedProjects(project, ownerUserId);
      const { storePath } = yield* projectRepositories.ofProject(project);
      const candidates = [
        { repository: `project ${project.name}`, gitDir: storePath },
        ...selectedReferences.map((reference) => ({
          repository: `reference ${reference.name}`,
          gitDir: reference.path,
        })),
        ...linkedProjects.map(({ linked, repository }) => ({
          repository: `project ${linked.name}`,
          gitDir: repository.storePath,
        })),
      ];
      const present = yield* Effect.filter(candidates, ({ gitDir }) =>
        Effect.promise(() => pathExists(gitDir)),
      );
      yield* Effect.forEach(
        present,
        ({ repository, gitDir }) => refuseRemoteCredentials(gitDir, repository),
        { discard: true },
      ).pipe(
        // The launch-input refusal every caller already answers with its message.
        Effect.mapError((error) => new DotfilesResolveError({ message: error.stderr })),
      );
    });

    /**
     * The project's links with their projects, as the session owner may use them
     * (docs/adr/0003): a link to a vanished project, a project in another organization, or one
     * the owner cannot see (a teammate's private project, say) is skipped with a warning, and
     * the session runs without that mount. Checked at every provision, claim and restore, so
     * access that changed after the link was made is honored.
     */
    const resolveLinkedProjects = Effect.fnUntraced(function* (
      project: Project,
      ownerUserId: string | null,
    ) {
      const links = yield* projectLinks
        .listForProject(project.id)
        .pipe(Effect.orElseSucceed(() => []));
      if (links.length === 0) return [];
      const owner = ownerUserId;
      const membership =
        owner === null ? null : yield* organizations.membershipIn(project.organizationId, owner);
      const resolved: Array<ResolvedLink> = [];
      for (const link of links) {
        const linked = yield* projects
          .byId(link.linkedProjectId)
          .pipe(Effect.catchTag("ProjectNotFoundError", () => Effect.succeed(null)));
        if (linked === null) continue;
        const usable = canUseLink(
          project,
          linked,
          owner === null || membership === null
            ? null
            : {
                userId: owner,
                organizationId: membership.organization.id,
                role: membership.role,
              },
        );
        if (usable) {
          resolved.push({
            link,
            linked,
            repository: yield* projectRepositories.ofProject(linked),
          });
        } else {
          yield* Effect.logWarning(
            "session engine: linked project skipped · the session owner cannot see it",
          ).pipe(Effect.annotateLogs({ projectId: project.id, link: link.name }));
        }
      }
      return resolved;
    });

    /**
     * Bind every linked project's worktree at its mount path (ADR-0001). Best-effort per
     * link: a worktree that no longer exists leaves that path unbound and a warning, never a
     * failed launch — the session's own repository is unaffected.
     */
    const bindLinkedProjects = Effect.fnUntraced(function* (
      workspace: WorkspaceRef,
      project: Project,
      ownerUserId: string | null,
    ) {
      for (const { link, linked } of yield* resolveLinkedProjects(project, ownerUserId)) {
        const worktree = yield* worktreesRepo.byName(linked.id, link.worktreeName);
        const outcome: Effect.Effect<unknown, Error | SealantPlatformError> =
          worktree === null
            ? Effect.fail(new Error(`${linked.name} has no worktree named ${link.worktreeName}`))
            : sealantWorkspaces.bindWorkspace(workspace.id, {
                mountPath: linkedProjectMountPath(link.name),
                subpath: worktree.directory,
              });
        yield* outcome.pipe(
          Effect.catch((error) =>
            Effect.logWarning("session engine: linked project not bound").pipe(
              Effect.annotateLogs({
                projectId: project.id,
                link: link.name,
                error: String(error),
              }),
            ),
          ),
        );
      }
    });

    return LinkedProjects.of({
      refuseWorkspaceRepositories,
      bindLinkedProjects,
      declaredMountsOf,
      resolveLinkedProjects,
    });
  });
  static readonly layerNoDeps: Layer.Layer<
    LinkedProjects,
    never,
    | SealantPlatformServices
    | WorktreesRepo
    | ReferencesRepo
    | ProjectMountsRepo
    | ProjectLinksRepo
    | FoldersRepo
    | SessionPrincipals
    | OrganizationMembersRepo
    | ProjectsRepo
    | ProjectRepositories
  > = Layer.effect(this, this.make);
  static readonly layer: Layer.Layer<
    LinkedProjects,
    never,
    | SealantPlatformServices
    | WorktreesRepo
    | ReferencesRepo
    | (
        | SessionsRepo
        | SessionScopeRegistry
        | DeploymentConfig
        | OrganizationSettingsRepo
        | CaptureRuntime
        | NetworkConfig
      )
    | ProjectMountsRepo
    | ProjectLinksRepo
    | FoldersRepo
    | OrganizationMembersRepo
    | ProjectsRepo
    | ProjectRepositories
  > = memoizedLayer(() =>
    this.layerNoDeps.pipe(Layer.provide(Layer.mergeAll(SessionPrincipals.layer))),
  );
}
