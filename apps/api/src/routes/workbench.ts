/**
 * The workbench handlers (plan §6): projects, sessions, and the session
 * change. Everything here is host-side — repos, the store, the engine; the
 * platform enters only when a session is launched, which is not an API
 * concern yet (the CLI launches; the API steers and reviews).
 *
 * Each handler group lives in `workbench/`, one module per group; this module is the entry
 * `api-live.ts` and the tests import.
 */

export { readFailure, observationOf, withSignerContext } from "./workbench/shared.ts";
export { ProjectsHandlers } from "./workbench/projects.ts";
export {
  CheckpointRequestLimit,
  withinCheckpointLimit,
  SessionChangesHandlers,
} from "./workbench/session-changes.ts";
export { DotfilesHandlers } from "./workbench/dotfiles.ts";
export { SettingsHandlers } from "./workbench/settings.ts";
export { GitKeysHandlers } from "./workbench/git-keys.ts";
export { ProjectMountsHandlers } from "./workbench/project-mounts.ts";
export { ProjectLinksHandlers } from "./workbench/project-links.ts";
export { ProjectRepositoriesHandlers } from "./workbench/project-repositories.ts";
export { rejectEnvironment, ProjectEnvironmentHandlers } from "./workbench/project-environment.ts";
export { ProjectSecretsHandlers } from "./workbench/project-secrets.ts";
export { ProjectClusterBindingsHandlers } from "./workbench/project-cluster-bindings.ts";
export { ProjectRecipesHandlers } from "./workbench/project-recipes.ts";
export { ReferencesHandlers } from "./workbench/references.ts";
export { SessionsHandlers } from "./workbench/sessions.ts";
