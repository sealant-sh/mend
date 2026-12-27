import {
  OpenApiFormat,
  FeatureUpdateRequest,
  AddProjectLink,
  AddProjectMount,
  AddProjectRepository,
  AddProjectServiceRecipe,
  AdoptProject,
  CreateProjectByName,
  ProjectApplyDotfilesRequest,
  ProjectDefaultShellProfileRequest,
  ProjectAutomationRequest,
  ProjectGitAuthRequest,
  ProjectHotSessionsRequest,
  ProjectInstallCommandRequest,
  ProjectInstallEnabledRequest,
  ProjectInheritUserSkillsRequest,
  ProjectReferenceSelection,
  ProjectVisibilityRequest,
  SetProjectFoldersRequest,
  ProjectWorkspaceImageRequest,
  UpdateProjectRepository,
} from "@mend/api-contracts";
import {
  WorktreeId,
  ProjectId,
  ProjectLinkId,
  ProjectMountId,
  ProjectRepositoryId,
  WorkspaceImage,
} from "@mend/domain";
import { CharterEdit, FeatureMapSnapshot, Outline, ProjectName } from "@mend/domain/workbench";
import { Schema } from "effect";

import { run } from "../api/index.ts";
import { input, procedure, router } from "./trpc.ts";

const byId = input(Schema.Struct({ id: ProjectId }));

/** Projects · references · mounts · recipes. */
export const projectsRouter = router({
  featureMapSummary: procedure.query(({ ctx }) =>
    run(ctx, (api) => api.projects.featureMapSummary()),
  ),
  featureFile: procedure
    .input(input(Schema.Struct({ id: ProjectId, file: Schema.String.check(Schema.isUUID()) })))
    .query(({ ctx, input: params }) => run(ctx, (api) => api.projects.featureFile({ params }))),
  featureMap: procedure
    .input(byId)
    .query(({ ctx, input: params }) => run(ctx, (api) => api.projects.featureMap({ params }))),
  featureMapApis: procedure
    .input(byId)
    .query(({ ctx, input: params }) => run(ctx, (api) => api.projects.featureMapApis({ params }))),
  featureMapOperation: procedure
    .input(input(Schema.Struct({ id: ProjectId, operation: Schema.String })))
    .query(({ ctx, input: params }) =>
      run(ctx, (api) => api.projects.featureMapOperation({ params })),
    ),
  exportFeatureMapApis: procedure
    .input(input(Schema.Struct({ id: ProjectId, format: OpenApiFormat })))
    .mutation(({ ctx, input: i }) =>
      run(ctx, (api) =>
        api.projects.exportFeatureMapApis({ params: { id: i.id }, query: { format: i.format } }),
      ),
    ),
  featureMapQueries: procedure
    .input(byId)
    .query(({ ctx, input: params }) =>
      run(ctx, (api) => api.projects.featureMapQueries({ params, query: {} })),
    ),
  featureMapQuery: procedure
    .input(input(Schema.Struct({ id: ProjectId, query: Schema.String })))
    .query(({ ctx, input: params }) => run(ctx, (api) => api.projects.featureMapQuery({ params }))),
  featureCatalogue: procedure
    .input(input(Schema.Struct({ id: ProjectId, feature: Schema.String })))
    .query(({ ctx, input: params }) =>
      run(ctx, (api) => api.projects.featureCatalogue({ params })),
    ),
  featureUpdate: procedure
    .input(input(Schema.Struct({ id: ProjectId, request: FeatureUpdateRequest })))
    .mutation(({ ctx, input: i }) =>
      run(ctx, (api) => api.projects.featureUpdate({ params: { id: i.id }, payload: i.request })),
    ),
  editFeatureMapCharter: procedure
    .input(input(Schema.Struct({ id: ProjectId, charter: CharterEdit })))
    .mutation(({ ctx, input: i }) =>
      run(ctx, (api) =>
        api.projects.editFeatureMapCharter({ params: { id: i.id }, payload: i.charter }),
      ),
    ),
  editFeatureMapOutline: procedure
    .input(input(Schema.Struct({ id: ProjectId, outline: Outline })))
    .mutation(({ ctx, input: i }) =>
      run(ctx, (api) =>
        api.projects.editFeatureMapOutline({ params: { id: i.id }, payload: i.outline }),
      ),
    ),
  saveFeatureMap: procedure
    .input(input(Schema.Struct({ id: ProjectId, snapshot: FeatureMapSnapshot })))
    .mutation(({ ctx, input: i }) =>
      run(ctx, (api) => api.projects.saveFeatureMap({ params: { id: i.id }, payload: i.snapshot })),
    ),
  featureSource: procedure
    .input(input(Schema.Struct({ id: ProjectId, worktree: Schema.optionalKey(WorktreeId) })))
    .query(async ({ ctx, input: i }) => {
      const query = { path: ".mend/features.md" };
      if (i.worktree !== undefined) {
        const id = i.worktree;
        return run(ctx, (api) => api.worktrees.contents({ params: { id }, query }));
      }
      return run(ctx, (api) => api.projects.contents({ params: { id: i.id }, query }));
    }),
  projectFile: procedure
    .input(
      input(
        Schema.Struct({
          id: ProjectId,
          path: Schema.Trimmed.check(Schema.isMinLength(1), Schema.isMaxLength(240)),
        }),
      ),
    )
    .query(({ ctx, input: i }) =>
      run(ctx, (api) => api.projects.contents({ params: { id: i.id }, query: { path: i.path } })),
    ),
  removed: procedure.query(({ ctx }) => run(ctx, (api) => api.projects.removed())),
  restore: procedure
    .input(input(Schema.Struct({ id: ProjectId, name: Schema.optionalKey(ProjectName) })))
    .mutation(({ ctx, input: i }) =>
      run(ctx, (api) =>
        api.projects.restore({
          params: { id: i.id },
          payload: i.name === undefined ? {} : { name: i.name },
        }),
      ),
    ),
  purge: procedure
    .input(input(Schema.Struct({ id: ProjectId, confirm: Schema.String })))
    .mutation(({ ctx, input: i }) =>
      run(ctx, (api) =>
        api.projects.purge({ params: { id: i.id }, payload: { confirm: i.confirm } }),
      ),
    ),
  list: procedure.query(({ ctx }) => run(ctx, (api) => api.projects.list())),
  detail: procedure
    .input(byId)
    .query(({ ctx, input: i }) =>
      run(ctx, (api) => api.projects.detail({ params: { id: i.id }, query: {} })),
    ),
  adopt: procedure
    .input(input(AdoptProject))
    .mutation(({ ctx, input: payload }) => run(ctx, (api) => api.projects.adopt({ payload }))),
  // A project with no repository yet, private to its creator (`POST /projects/new`).
  createNew: procedure
    .input(input(CreateProjectByName))
    .mutation(({ ctx, input: payload }) => run(ctx, (api) => api.projects.createNew({ payload }))),
  // How far the caller's own adoption under this key got (`adopt`'s `adoptionId`).
  adoption: procedure
    .input(input(Schema.Struct({ id: Schema.String })))
    .query(({ ctx, input: i }) =>
      run(ctx, (api) => api.projects.adoption({ params: { id: i.id } })),
    ),
  setVisibility: procedure
    .input(
      input(
        Schema.Struct({ id: ProjectId, visibility: ProjectVisibilityRequest.fields.visibility }),
      ),
    )
    .mutation(({ ctx, input: i }) =>
      run(ctx, (api) =>
        api.projects.visibility({
          params: { id: i.id },
          payload: new ProjectVisibilityRequest({ visibility: i.visibility }),
        }),
      ),
    ),
  setNewWorktreesUseProjectResources: procedure
    .input(input(Schema.Struct({ id: ProjectId, newWorktreesUseProjectResources: Schema.Boolean })))
    .mutation(({ ctx, input: i }) =>
      run(ctx, (api) =>
        api.projects.newWorktreesUseProjectResources({
          params: { id: i.id },
          payload: { newWorktreesUseProjectResources: i.newWorktreesUseProjectResources },
        }),
      ),
    ),
  folders: procedure
    .input(byId)
    .query(({ ctx, input: i }) =>
      run(ctx, (api) => api.folders.forProject({ params: { id: i.id } })),
    ),
  setFolders: procedure
    .input(
      input(
        Schema.Struct({ id: ProjectId, selections: SetProjectFoldersRequest.fields.selections }),
      ),
    )
    .mutation(({ ctx, input: i }) =>
      run(ctx, (api) =>
        api.folders.selectForProject({
          params: { id: i.id },
          payload: new SetProjectFoldersRequest({ selections: i.selections }),
        }),
      ),
    ),
  // Renames the project only: its store and worktrees stay where they are (`POST /projects/:id/name`).
  // Refused for anyone the project's `capabilities.manage` leaves out, as a missing project.
  rename: procedure
    .input(input(Schema.Struct({ id: ProjectId, name: Schema.String })))
    .mutation(({ ctx, input: i }) =>
      run(ctx, (api) => api.projects.rename({ params: { id: i.id }, payload: { name: i.name } })),
    ),
  remove: procedure
    .input(byId)
    .mutation(({ ctx, input: i }) =>
      run(ctx, (api) => api.projects.remove({ params: { id: i.id } })),
    ),
  setAutomation: procedure
    .input(input(Schema.Struct({ id: ProjectId, choices: ProjectAutomationRequest })))
    .mutation(({ ctx, input: i }) =>
      run(ctx, (api) => api.projects.automation({ params: { id: i.id }, payload: i.choices })),
    ),
  // The project's own image, a plain value (docs/adr/0025): saving it starts no build; the next
  // session launched, or the ready workspaces the save rewarms, build it.
  setWorkspaceImage: procedure
    .input(
      input(
        Schema.Struct({
          id: ProjectId,
          request: Schema.Struct({ workspaceImage: WorkspaceImage }),
        }),
      ),
    )
    .mutation(({ ctx, input: i }) =>
      run(ctx, (api) =>
        api.projects.workspaceImage({
          params: { id: i.id },
          payload: new ProjectWorkspaceImageRequest({ workspaceImage: i.request.workspaceImage }),
        }),
      ),
    ),
  setApplyDotfiles: procedure
    .input(input(Schema.Struct({ id: ProjectId, request: ProjectApplyDotfilesRequest })))
    .mutation(({ ctx, input: i }) =>
      run(ctx, (api) => api.projects.applyDotfiles({ params: { id: i.id }, payload: i.request })),
    ),
  setDefaultShellProfile: procedure
    .input(input(Schema.Struct({ id: ProjectId, request: ProjectDefaultShellProfileRequest })))
    .mutation(({ ctx, input: i }) =>
      run(ctx, (api) =>
        api.projects.defaultShellProfile({ params: { id: i.id }, payload: i.request }),
      ),
    ),
  setInheritUserSkills: procedure
    .input(input(Schema.Struct({ id: ProjectId, request: ProjectInheritUserSkillsRequest })))
    .mutation(({ ctx, input: i }) =>
      run(ctx, (api) =>
        api.projects.inheritUserSkills({ params: { id: i.id }, payload: i.request }),
      ),
    ),
  setGitAuth: procedure
    .input(input(Schema.Struct({ id: ProjectId, request: ProjectGitAuthRequest })))
    .mutation(({ ctx, input: i }) =>
      run(ctx, (api) => api.projects.gitAuth({ params: { id: i.id }, payload: i.request })),
    ),
  setHotSessions: procedure
    .input(input(Schema.Struct({ id: ProjectId, request: ProjectHotSessionsRequest })))
    .mutation(({ ctx, input: i }) =>
      run(ctx, (api) => api.projects.hotSessions({ params: { id: i.id }, payload: i.request })),
    ),
  setInstallCommand: procedure
    .input(input(Schema.Struct({ id: ProjectId, request: ProjectInstallCommandRequest })))
    .mutation(({ ctx, input: i }) =>
      run(ctx, (api) => api.projects.installCommand({ params: { id: i.id }, payload: i.request })),
    ),
  setInstallEnabled: procedure
    .input(input(Schema.Struct({ id: ProjectId, request: ProjectInstallEnabledRequest })))
    .mutation(({ ctx, input: i }) =>
      run(ctx, (api) => api.projects.installEnabled({ params: { id: i.id }, payload: i.request })),
    ),
  installDetection: procedure
    .input(byId)
    .query(({ ctx, input: i }) =>
      run(ctx, (api) => api.projects.installDetection({ params: { id: i.id } })),
    ),
  hotSessionsStatus: procedure
    .input(byId)
    .query(({ ctx, input: i }) =>
      run(ctx, (api) => api.projects.hotSessionsStatus({ params: { id: i.id } })),
    ),
  branches: procedure
    .input(byId)
    .query(({ ctx, input: i }) =>
      run(ctx, (api) => api.projects.branches({ params: { id: i.id } })),
    ),
  refresh: procedure
    .input(byId)
    .mutation(({ ctx, input: i }) =>
      run(ctx, (api) => api.projects.refresh({ params: { id: i.id } })),
    ),
  references: procedure
    .input(byId)
    .query(({ ctx, input: i }) =>
      run(ctx, (api) => api.references.forProject({ params: { id: i.id } })),
    ),
  selectReferences: procedure
    .input(input(Schema.Struct({ id: ProjectId, selection: ProjectReferenceSelection })))
    .mutation(({ ctx, input: i }) =>
      run(ctx, (api) =>
        api.references.selectForProject({ params: { id: i.id }, payload: i.selection }),
      ),
    ),
  mounts: procedure
    .input(byId)
    .query(({ ctx, input: i }) =>
      run(ctx, (api) => api.projectMounts.list({ params: { id: i.id } })),
    ),
  addMount: procedure
    .input(input(Schema.Struct({ id: ProjectId, mount: AddProjectMount })))
    .mutation(({ ctx, input: i }) =>
      run(ctx, (api) => api.projectMounts.add({ params: { id: i.id }, payload: i.mount })),
    ),
  removeMount: procedure
    .input(input(Schema.Struct({ id: ProjectId, mountId: ProjectMountId })))
    .mutation(({ ctx, input: i }) =>
      run(ctx, (api) => api.projectMounts.remove({ params: { id: i.id, mountId: i.mountId } })),
    ),
  links: procedure
    .input(byId)
    .query(({ ctx, input: i }) =>
      run(ctx, (api) => api.projectLinks.list({ params: { id: i.id } })),
    ),
  addLink: procedure
    .input(input(Schema.Struct({ id: ProjectId, link: AddProjectLink })))
    .mutation(({ ctx, input: i }) =>
      run(ctx, (api) => api.projectLinks.add({ params: { id: i.id }, payload: i.link })),
    ),
  removeLink: procedure
    .input(input(Schema.Struct({ id: ProjectId, linkId: ProjectLinkId })))
    .mutation(({ ctx, input: i }) =>
      run(ctx, (api) => api.projectLinks.remove({ params: { id: i.id, linkId: i.linkId } })),
    ),
  // The Git repositories the project owns (docs/adr/0032), in order: sessions work in the first.
  repositories: procedure
    .input(byId)
    .query(({ ctx, input: i }) =>
      run(ctx, (api) => api.projectRepositories.list({ params: { id: i.id } })),
    ),
  addRepository: procedure
    .input(input(Schema.Struct({ id: ProjectId, repository: AddProjectRepository })))
    .mutation(({ ctx, input: i }) =>
      run(ctx, (api) =>
        api.projectRepositories.add({ params: { id: i.id }, payload: i.repository }),
      ),
    ),
  updateRepository: procedure
    .input(
      input(
        Schema.Struct({
          id: ProjectId,
          repositoryId: ProjectRepositoryId,
          change: UpdateProjectRepository,
        }),
      ),
    )
    .mutation(({ ctx, input: i }) =>
      run(ctx, (api) =>
        api.projectRepositories.update({
          params: { id: i.id, repositoryId: i.repositoryId },
          payload: i.change,
        }),
      ),
    ),
  // `force` drops unlanded changes the caller may discard; the refusal without it names each.
  removeRepository: procedure
    .input(
      input(
        Schema.Struct({ id: ProjectId, repositoryId: ProjectRepositoryId, force: Schema.Boolean }),
      ),
    )
    .mutation(({ ctx, input: i }) =>
      run(ctx, (api) =>
        api.projectRepositories.remove({
          params: { id: i.id, repositoryId: i.repositoryId },
          query: i.force ? { force: "true" } : {},
        }),
      ),
    ),
  repositoryBranches: procedure
    .input(input(Schema.Struct({ id: ProjectId, repositoryId: ProjectRepositoryId })))
    .query(({ ctx, input: i }) =>
      run(ctx, (api) =>
        api.projectRepositories.branches({ params: { id: i.id, repositoryId: i.repositoryId } }),
      ),
    ),
  // The project's mend.toml as its default branch holds it, read whole (`GET /projects/:id/contents`):
  // `.mend/mend.toml`, else the older `mend.toml` at the root, the order sessions read them in. Null
  // when the branch has neither. Mend has no read of the file's Services for a project without a
  // session, so the Services settings page shows the file itself.
  mendToml: procedure.input(byId).query(async ({ ctx, input: i }) => {
    for (const path of [".mend/mend.toml", "mend.toml"]) {
      const read = await run(ctx, (api) =>
        api.projects.contents({ params: { id: i.id }, query: { path } }),
      );
      if (read.file !== null) return read.file;
    }
    return null;
  }),
  recipes: procedure
    .input(byId)
    .query(({ ctx, input: i }) =>
      run(ctx, (api) => api.projectRecipes.list({ params: { id: i.id } })),
    ),
  addRecipe: procedure
    .input(input(Schema.Struct({ id: ProjectId, recipe: AddProjectServiceRecipe })))
    .mutation(({ ctx, input: i }) =>
      run(ctx, (api) => api.projectRecipes.add({ params: { id: i.id }, payload: i.recipe })),
    ),
  removeRecipe: procedure
    .input(input(Schema.Struct({ id: ProjectId, name: Schema.String })))
    .mutation(({ ctx, input: i }) =>
      run(ctx, (api) => api.projectRecipes.remove({ params: { id: i.id, name: i.name } })),
    ),
});
