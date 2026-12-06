import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import { MendDeviceRefused, MendUnavailable } from "./mend-errors.ts";
export { MendDeviceRefused, MendNotFound, MendUnavailable } from "./mend-errors.ts";
import {
  MendBranch,
  type MendCommand,
  type MendContentsQuestion,
  MendGithubRepository,
  type MendRawFile,
  type MendRawFileRequest,
  MendRawFileUnavailable,
  type MendRead,
  type MendRemoval,
  answered,
  decodeBranches,
  decodeFileListing,
  decodeProjectDetail,
  decodeProjects,
  decodeSkills,
  MendHttp,
} from "./mend-client.ts";
import {
  MendProject,
  MendWorktreeContents,
  MendFileListing,
  MendSkill,
  MendProjectDetail,
} from "./mend-workbench.ts";

/** A person's projects in Mend: adopted, created, renamed, read, refreshed and removed, with their files, skills and default-branch contents. */
export interface MendProjectsShape {
  /** Adopt a remote into Mend’s private project store using the caller’s git access. */
  readonly adoptProject: (
    deviceToken: string,
    name: string,
    source: string,
  ) => MendCommand<MendProject>;
  /** Rename a manageable project in Mend. */
  readonly renameProject: (
    deviceToken: string,
    projectId: string,
    name: string,
  ) => MendCommand<MendProject>;
  /** Resolve a repository in a workspace carrying only the caller’s GitHub login. */
  readonly lookupRepository: (
    deviceToken: string,
    repository: string,
  ) => MendCommand<MendGithubRepository>;
  /** `POST /api/projects/new`: a private project named `name`, or `name-2` on, with a README. */
  readonly createProject: (deviceToken: string, name: string) => MendCommand<MendProject>;
  /** `POST /api/projects/scratch`: the person's scratch project, created on first use. */
  readonly ensureScratchProject: (deviceToken: string) => MendCommand<MendProject>;
  /** `GET /api/projects`: the projects the person can see. */
  readonly listProjects: (deviceToken: string) => MendRead<ReadonlyArray<MendProject>>;
  /** `GET /api/projects/:id`: the project, its sessions and their list facts. */
  readonly projectDetail: (deviceToken: string, projectId: string) => MendRead<MendProjectDetail>;
  /**
   * `GET /api/projects/:id/branches`: the branches the project's store holds now (no fetch), as
   * the composer's branch picker reads them. Never a session branch.
   */
  readonly projectBranches: (
    deviceToken: string,
    projectId: string,
  ) => MendRead<ReadonlyArray<MendBranch>>;
  /**
   * `POST /api/projects/:id/refresh`: fetches every origin branch into the project's store, then
   * answers its branches, so a worktree made from a branch afterwards starts at origin's tip.
   */
  readonly refreshProject: (
    deviceToken: string,
    projectId: string,
  ) => MendCommand<ReadonlyArray<MendBranch>>;
  /** `DELETE /api/projects/:id`, which has no force. */
  readonly removeProject: (
    deviceToken: string,
    projectId: string,
  ) => Effect.Effect<MendRemoval, MendDeviceRefused | MendUnavailable>;
  /**
   * `GET /api/projects/:id/files?session=`: every file of the session's worktree, or, with no
   * session, of the project's default branch. Mend checks the project's visibility.
   */
  readonly projectFiles: (
    deviceToken: string,
    projectId: string,
    sessionId: string | null,
    after?: string,
  ) => MendRead<MendFileListing>;
  /** `GET /api/skills`: the person's own skill library. */
  readonly listSkills: (deviceToken: string) => MendRead<ReadonlyArray<MendSkill>>;
  /** `GET /api/projects/:id/skills`: the project's skill library. */
  readonly projectSkills: (
    deviceToken: string,
    projectId: string,
  ) => MendRead<ReadonlyArray<MendSkill>>;
  /**
   * `GET /api/worktrees/:id/contents`: one file (as it stands, or at a checkpoint) or the lines a
   * search matches. A path Mend refuses (outside the worktree) is its 422, a refusal. A path with
   * no readable file is `file: null` (Mend's 404 `NotFound` naming the path); a worktree or
   * checkpoint Mend does not have is `MendNotFound`.
   */
  /** Reads/searches the project's default branch, before a worktree exists. */
  readonly projectContents: (
    deviceToken: string,
    projectId: string,
    question: MendContentsQuestion,
  ) => MendCommand<MendWorktreeContents>;
  /** Default-branch bytes through Mend's bounded raw cache. */
  readonly openProjectRawFile: (
    deviceToken: Redacted.Redacted,
    projectId: string,
    input: MendRawFileRequest,
  ) => Effect.Effect<MendRawFile, MendRawFileUnavailable | MendDeviceRefused, Scope.Scope>;
}

export const makeMendProjects: Effect.Effect<MendProjectsShape, never, MendHttp> = Effect.gen(
  function* () {
    const { read, command, removal, openRawAt, contentsAt } = yield* MendHttp;
    const adoptProject = (token: string, name: string, source: string) =>
      answered(
        command(
          "POST /api/projects",
          "/api/projects",
          token,
          { name, source, visibility: "private" },
          Schema.decodeUnknownEffect(MendProject),
        ),
        "POST /api/projects",
      );
    const renameProject = (token: string, id: string, name: string) =>
      answered(
        command(
          "POST /api/projects/:id/name",
          `/api/projects/${encodeURIComponent(id)}/name`,
          token,
          { name },
          Schema.decodeUnknownEffect(MendProject),
        ),
        "POST /api/projects/:id/name",
      );
    const lookupRepository = (token: string, repository: string) =>
      answered(
        command(
          "POST /api/github/repository",
          "/api/github/repository",
          token,
          { repository },
          Schema.decodeUnknownEffect(MendGithubRepository),
        ),
        "POST /api/github/repository",
      );
    const createProject = (deviceToken: string, name: string) =>
      answered(
        command(
          "POST /api/projects/new",
          "/api/projects/new",
          deviceToken,
          { name },
          Schema.decodeUnknownEffect(MendProject),
        ),
        "POST /api/projects/new",
      );
    const ensureScratchProject = (deviceToken: string) =>
      answered(
        command(
          "POST /api/projects/scratch",
          "/api/projects/scratch",
          deviceToken,
          {},
          Schema.decodeUnknownEffect(MendProject),
        ),
        "POST /api/projects/scratch",
      );
    const listProjects = (deviceToken: string) =>
      read("GET /api/projects", "/api/projects", deviceToken, decodeProjects);
    const projectDetail = (deviceToken: string, projectId: string) =>
      read(
        "GET /api/projects/:id",
        `/api/projects/${encodeURIComponent(projectId)}?deadEnds=include`,
        deviceToken,
        decodeProjectDetail,
      );
    const projectBranches = (deviceToken: string, projectId: string) =>
      read(
        "GET /api/projects/:id/branches",
        `/api/projects/${encodeURIComponent(projectId)}/branches`,
        deviceToken,
        decodeBranches,
      );
    const refreshProject = (deviceToken: string, projectId: string) =>
      answered(
        command(
          "POST /api/projects/:id/refresh",
          `/api/projects/${encodeURIComponent(projectId)}/refresh`,
          deviceToken,
          {},
          decodeBranches,
        ),
        "POST /api/projects/:id/refresh",
      );
    const removeProject = (deviceToken: string, projectId: string) =>
      removal(
        "DELETE /api/projects/:id",
        `/api/projects/${encodeURIComponent(projectId)}`,
        deviceToken,
      );
    const projectFiles = (
      deviceToken: string,
      projectId: string,
      sessionId: string | null,
      after?: string,
    ) => {
      const query = new URLSearchParams();
      if (sessionId !== null) query.set("session", sessionId);
      if (after !== undefined) query.set("after", after);
      return read(
        "GET /api/projects/:id/files",
        `/api/projects/${encodeURIComponent(projectId)}/files${
          query.size === 0 ? "" : `?${query}`
        }`,
        deviceToken,
        decodeFileListing,
      );
    };
    const listSkills = (deviceToken: string) =>
      read("GET /api/skills", "/api/skills", deviceToken, decodeSkills);
    const projectSkills = (deviceToken: string, projectId: string) =>
      read(
        "GET /api/projects/:id/skills",
        `/api/projects/${encodeURIComponent(projectId)}/skills`,
        deviceToken,
        decodeSkills,
      );
    const projectContents: MendProjectsShape["projectContents"] = (token, id, question) =>
      contentsAt(token, "projects", id, question);
    const openProjectRawFile: MendProjectsShape["openProjectRawFile"] = (token, id, input) =>
      openRawAt(token, "projects", id, input);

    return MendProjects.of({
      adoptProject,
      renameProject,
      lookupRepository,
      createProject,
      ensureScratchProject,
      listProjects,
      projectDetail,
      projectBranches,
      refreshProject,
      removeProject,
      projectFiles,
      listSkills,
      projectSkills,
      projectContents,
      openProjectRawFile,
    });
  },
);

/** A person's projects in Mend: adopted, created, renamed, read, refreshed and removed, with their files, skills and default-branch contents. */
export class MendProjects extends Context.Service<MendProjects, MendProjectsShape>()(
  "@mend/t3-gateway/MendProjects",
) {
  static readonly layer: Layer.Layer<MendProjects, never, MendHttp> = Layer.effect(
    MendProjects,
    makeMendProjects,
  );
}
