/**
 * Where a session's worktree is inside its workspace, in every workspace: the agent's working
 * directory. A Git repository, or, in a worktree of several repositories, the plain folder that
 * holds one directory for each (docs/adr/0032).
 */
export const WORKSPACE_REPO = "/workspace/repo";

/**
 * Where one repository of a worktree is checked out in its workspace. `name` is null in a worktree
 * of one repository, which is the working directory itself.
 */
export const workspaceCheckoutPath = (name: string | null): string =>
  name === null ? WORKSPACE_REPO : `${WORKSPACE_REPO}/${name}`;
