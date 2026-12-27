import {
  type AddProjectRepository,
  CurrentUser,
  NotFound,
  ProjectRepositoryEntry,
  type RepositorySource,
  StoreFailure,
  type UpdateProjectRepository,
} from "@mend/api-contracts";
import { AuditEventsRepo, ProjectRepositories, UserGitAccessRepo } from "@mend/db";
import { type ProjectId, ProjectRepositoryId } from "@mend/domain";
import {
  AMBIENT_REMOVED_GUIDANCE,
  type GitAuthMode,
  type Project,
  type ProjectRepository,
  type RequestedGitAuthMode,
  RepositoryCloneUrl,
  redactRepositoryUrl,
  repositoryCloneUrlIssue,
  repositoryNameIssue,
  repositoryNameOf,
} from "@mend/domain/workbench";
import { repositoryDirectoryOf, StoreRepositories } from "@mend/store";
import { Effect } from "effect";

import { ProjectAccess } from "./access.ts";
import { removeAdoptedCloneUnlessRecorded } from "./adopted-clone.ts";
import { importAdoptedProjectSkills } from "./adoption-skills.ts";
import { type AdoptionReporter, Adoptions } from "./adoptions.ts";
import {
  detectInstallIn,
  ensureKeyFor,
  queueInstall,
  readableGitFailure,
  remoteEnvFor,
  rewarmHotSessions,
  withSignerContext,
} from "./routes/workbench/shared.ts";

/** A project's repositories as people read them (docs/adr/0032), in order. */
export const listRepositories = Effect.fnUntraced(function* (projectId: ProjectId) {
  const repositories = yield* ProjectRepositories;
  const [all, use] = yield* Effect.all([
    repositories.listOf(projectId),
    repositories.useOf(projectId),
  ]);
  return yield* Effect.forEach(
    all,
    (repository) => entryOf(repository, use.get(repository.id) ?? { worktrees: 0, sessions: 0 }),
    // Each reads one tree of its own clone with git.
    { concurrency: 4 },
  );
});

/**
 * Adopts a repository into a project: a clone of a Git URL, or a copy of one another project has
 * in the store. Either way the store holds a repository of this project's own, and nothing about
 * the other project changes. Refused before anything is cloned when the name is taken.
 */
export const addRepository = Effect.fn("mend.project.add_repository")(function* (
  project: Project,
  request: AddProjectRepository,
) {
  const caller = yield* CurrentUser;
  const repositories = yield* ProjectRepositories;
  const plan = yield* planOf(project, request.source);
  const name = request.name?.trim() ?? plan.name;
  const issue = repositoryNameIssue(
    name,
    (yield* repositories.listOf(project.id)).map((repository) => repository.name),
  );
  if (issue !== null) return yield* new StoreFailure({ message: issue });
  const id = ProjectRepositoryId.make(crypto.randomUUID());
  // Git's own words when the clone fails, beside the sentence Mend makes of them.
  let gitSaid: string | null = null;
  const adopt = (report: AdoptionReporter) =>
    Effect.gen(function* () {
      const adopted = yield* cloneOf(project, name, repositoryDirectoryOf(project.id, id), plan, {
        report,
        heard: (stderr) => {
          gitSaid = stderr;
        },
      });
      report.recording();
      const added = yield* repositories
        .add({
          id,
          projectId: project.id,
          name,
          originUrl: plan.originUrl,
          storePath: adopted.storePath,
          defaultBranch: adopted.defaultBranch,
          adoptedSha: adopted.headSha,
          gitAuthMode: plan.gitAuthMode,
          installCommand: plan.installCommand,
        })
        .pipe(
          Effect.catchTags({
            ProjectNotFoundError: () => Effect.fail(new NotFound({ id: project.id })),
            RepositoryNameTakenError: () => Effect.fail(nameTaken(name)),
          }),
          removeAdoptedCloneUnlessRecorded(adopted.storePath),
        );
      yield* (yield* AuditEventsRepo).record({
        organizationId: project.organizationId,
        actorUserId: caller.user.id,
        action: "project.repository_added",
        subjectType: "project",
        subjectId: project.id,
        data: { name, project: project.name },
      });
      // Its skills join the project's library, where every session finds them.
      yield* importAdoptedProjectSkills({
        projectId: project.id,
        storePath: adopted.storePath,
        headSha: adopted.headSha,
        keepExisting: true,
      }).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Added repository skills import failed; keeping repository").pipe(
            Effect.annotateLogs({ projectId: project.id, repositoryId: id, error: String(error) }),
          ),
        ),
      );
      // Ready workspaces were laid out without it.
      yield* rewarmHotSessions(project.id);
      return yield* entryOf(added, { worktrees: 0, sessions: 0 });
    });
  if (request.adoptionId === undefined)
    return yield* adopt({ store: () => undefined, recording: () => undefined });
  return yield* (yield* Adoptions).run(
    {
      id: request.adoptionId.toLowerCase(),
      ownerUserId: caller.user.id,
      name,
      source: plan.originUrl === null ? "" : redactRepositoryUrl(plan.originUrl),
      projectId: project.id,
    },
    adopt,
    (failure) => ({
      failure:
        failure._tag === "NotFound"
          ? "The project was removed while the repository was cloning."
          : failure.message,
      gitSaid,
    }),
  );
});

/**
 * Changes what a person sets on one repository. New sessions start from its default branch, in a
 * directory of its name, so ready workspaces warmed for the old values go.
 */
export const updateRepository = Effect.fnUntraced(function* (
  project: Project,
  repositoryId: ProjectRepositoryId,
  request: UpdateProjectRepository,
) {
  const repositories = yield* ProjectRepositories;
  const all = yield* repositories.listOf(project.id);
  const current = all.find((repository) => repository.id === repositoryId);
  if (current === undefined) return yield* new NotFound({ id: repositoryId });
  const name = request.name?.trim();
  if (name !== undefined && name !== current.name) {
    const issue = repositoryNameIssue(
      name,
      all.map((repository) => repository.name),
    );
    if (issue !== null) return yield* new StoreFailure({ message: issue });
  }
  const gitAuthMode =
    request.gitAuthMode === undefined ? undefined : yield* supported(request.gitAuthMode);
  if (gitAuthMode !== undefined) yield* ensureKeyFor(gitAuthMode);
  const branch = request.defaultBranch?.trim();
  if (branch !== undefined && branch !== current.defaultBranch)
    yield* (yield* StoreRepositories).setDefaultBranch(current.storePath, branch).pipe(
      Effect.mapError(
        () =>
          new StoreFailure({
            message: `Mend's copy of ${current.name} has no branch named ${branch}. Refresh the project if the branch is new.`,
          }),
      ),
    );
  const updated = yield* repositories
    .update(project.id, repositoryId, {
      ...(name === undefined ? {} : { name }),
      ...(branch === undefined ? {} : { defaultBranch: branch }),
      ...(gitAuthMode === undefined ? {} : { gitAuthMode }),
      ...(request.installCommand === undefined
        ? {}
        : { installCommand: request.installCommand?.trim() ?? null }),
    })
    .pipe(
      Effect.catchTag("RepositoryNameTakenError", (error) => Effect.fail(nameTaken(error.name))),
    );
  if (updated === null) return yield* new NotFound({ id: repositoryId });
  if (updated.defaultBranch !== current.defaultBranch || updated.name !== current.name)
    yield* rewarmHotSessions(project.id);
  if (all[0]?.id === repositoryId) {
    if (request.installCommand !== undefined && project.installEnabled)
      yield* queueInstall({ id: project.id, updatedAt: updated.updatedAt });
  }
  const use = yield* repositories.useOf(project.id);
  return yield* entryOf(updated, use.get(repositoryId) ?? { worktrees: 0, sessions: 0 });
});

const nameTaken = (name: string) =>
  new StoreFailure({ message: repositoryNameIssue(name, [name]) ?? "" });

const entryOf = Effect.fnUntraced(function* (
  repository: ProjectRepository,
  use: { readonly worktrees: number; readonly sessions: number },
) {
  const install = yield* detectInstallIn(repository);
  const { storePath: _onServer, ...shown } = repository;
  return new ProjectRepositoryEntry({
    ...shown,
    detectedInstallCommand: install?.detected?.command ?? null,
    ...use,
  });
});

/** Where a repository comes from, decided before anything is cloned. */
interface AdoptionPlan {
  /** The name it takes when the request gives none. */
  readonly name: string;
  readonly originUrl: string | null;
  readonly gitAuthMode: GitAuthMode;
  readonly installCommand: string | null;
  readonly clone:
    | { readonly from: "url"; readonly url: RepositoryCloneUrl }
    | { readonly from: "store"; readonly storePath: string };
}

const supported = (mode: RequestedGitAuthMode) =>
  mode === "ambient"
    ? Effect.fail(new StoreFailure({ message: AMBIENT_REMOVED_GUIDANCE }))
    : Effect.succeed(mode);

const planOf = Effect.fnUntraced(function* (project: Project, source: RepositorySource) {
  if (source.from === "url") {
    // The route refuses what the schema does not, as `AdoptProject` does: the reason, never the URL.
    const issue = repositoryCloneUrlIssue(source.url);
    if (issue !== null) return yield* new StoreFailure({ message: issue });
    const { user } = yield* CurrentUser;
    const requested =
      source.gitAuthMode === undefined ? null : yield* supported(source.gitAuthMode);
    const url = RepositoryCloneUrl.make(source.url);
    return {
      name: repositoryNameOf(url, project.name),
      originUrl: url,
      gitAuthMode: requested ?? (yield* (yield* UserGitAccessRepo).mode(user.id)) ?? "mend-key",
      installCommand: null,
      clone: { from: "url", url },
    } satisfies AdoptionPlan;
  }
  if (source.projectId === project.id)
    return yield* new StoreFailure({ message: "Choose a project other than this one." });
  // Same organization, and visible to the caller: a private project's only to its creator.
  const other = yield* (yield* ProjectAccess).project(source.projectId);
  if (other.organizationId !== project.organizationId)
    return yield* new NotFound({ id: source.projectId });
  const theirs = yield* (yield* ProjectRepositories).listOf(other.id);
  const [only] = theirs;
  if (source.repositoryId === undefined && theirs.length > 1)
    return yield* new StoreFailure({
      message: `${other.name} has several repositories: ${theirs.map(({ name }) => name).join(", ")}. Say which one to add.`,
    });
  const chosen =
    source.repositoryId === undefined
      ? only
      : theirs.find((repository) => repository.id === source.repositoryId);
  if (chosen === undefined)
    return yield* new NotFound({ id: source.repositoryId ?? source.projectId });
  return {
    name: chosen.name,
    originUrl: chosen.originUrl,
    gitAuthMode: chosen.gitAuthMode,
    installCommand: chosen.installCommand,
    clone: { from: "store", storePath: chosen.storePath },
  } satisfies AdoptionPlan;
});

/** Puts the repository in the store under `directory`, by the plan's way. */
const cloneOf = Effect.fnUntraced(function* (
  project: Project,
  name: string,
  directory: string,
  plan: AdoptionPlan,
  listeners: {
    readonly report: AdoptionReporter;
    readonly heard: (stderr: string | null) => void;
  },
) {
  const { user } = yield* CurrentUser;
  const store = yield* StoreRepositories;
  if (plan.clone.from === "store") {
    listeners.report.store({ _tag: "Cloning", git: null });
    return yield* store
      .copyRepository(directory, {
        storePath: plan.clone.storePath,
        originUrl: plan.originUrl,
      })
      .pipe(
        Effect.tapError((error) =>
          Effect.logWarning("project repositories: a copy from another project failed").pipe(
            Effect.annotateLogs({ projectId: project.id, stderr: error.stderr }),
          ),
        ),
        Effect.mapError(
          () => new StoreFailure({ message: `Mend couldn't copy ${name} from its store.` }),
        ),
      );
  }
  const { url } = plan.clone;
  const remoteEnv = yield* remoteEnvFor(plan.gitAuthMode, user.id, url);
  return yield* withSignerContext(
    plan.gitAuthMode,
    user.id,
    `add ${name} to ${project.name} → ${url}`,
    store.adopt(directory, url, remoteEnv, listeners.report.store).pipe(
      Effect.tapError((error) =>
        Effect.sync(() => listeners.heard(error.cause.stderr === "" ? null : error.cause.stderr)),
      ),
      Effect.mapError((error) => readableGitFailure(error.cause, plan.gitAuthMode, url)),
    ),
  );
});
