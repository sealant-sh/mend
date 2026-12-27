import { accessKeysRouter } from "./access-keys.ts";
import { accessPoliciesRouter } from "./access-policies.ts";
import { boatKeyRouter } from "./boat-key.ts";
import { changesRouter } from "./changes.ts";
import { devicesRouter } from "./devices.ts";
import { dopplerRouter } from "./doppler.ts";
import { environmentRouter } from "./environment.ts";
import { executorRouter } from "./executor.ts";
import { foldersRouter } from "./folders.ts";
import { gitRouter } from "./git.ts";
import { githubRouter } from "./github.ts";
import { harnessesRouter } from "./harnesses.ts";
import { jiraRouter } from "./jira.ts";
import { landingsRouter } from "./landings.ts";
import { layoutsRouter } from "./layouts.ts";
import { linearRouter } from "./linear.ts";
import { mcpServersRouter } from "./mcp-servers.ts";
import { memoryRouter } from "./memory.ts";
import { nodesRouter } from "./nodes.ts";
import { operatorRouter } from "./operator.ts";
import { organizationRouter } from "./organization.ts";
import { organizationsRouter } from "./organizations.ts";
import { pagesRouter } from "./pages.ts";
import { platformRouter } from "./platform.ts";
import { previewsRouter } from "./previews.ts";
import { projectsRouter } from "./projects.ts";
import { queueRouter } from "./queue.ts";
import { queuedSessionsRouter } from "./queued-sessions.ts";
import { resourcesRouter } from "./resources.ts";
import { screensRouter } from "./screens.ts";
import { sentryRouter } from "./sentry.ts";
import { servicesRouter } from "./services.ts";
import { sessionsRouter } from "./sessions.ts";
import { settingsRouter } from "./settings.ts";
import { skillsRouter } from "./skills.ts";
import { slackRouter } from "./slack.ts";
import { router } from "./trpc.ts";
import { worktreesRouter } from "./worktrees.ts";

/**
 * The web tier's tRPC surface (plan: the UI never calls the API directly).
 * Every procedure is an Effect program over the contract-derived client
 * (../api) — the contract owns paths, validation and error statuses; superjson
 * carries the Type side to the browser intact.
 *
 * Raw data planes stay OUTSIDE tRPC by design: the terminal WebSocket
 * (/api/tty), the screen socket (/api/screen-socket), the service tunnel, the
 * keys bridge, and the SSE event stream are held connections that tRPC's
 * request/response model does not fit; the web server proxies them verbatim.
 */
export const appRouter = router({
  accessKeys: accessKeysRouter,
  accessPolicies: accessPoliciesRouter,
  boatKey: boatKeyRouter,
  changes: changesRouter,
  devices: devicesRouter,
  doppler: dopplerRouter,
  executor: executorRouter,
  environment: environmentRouter,
  folders: foldersRouter,
  git: gitRouter,
  github: githubRouter,
  harnesses: harnessesRouter,
  jira: jiraRouter,
  landings: landingsRouter,
  layouts: layoutsRouter,
  linear: linearRouter,
  sentry: sentryRouter,
  mcpServers: mcpServersRouter,
  memory: memoryRouter,
  nodes: nodesRouter,
  operator: operatorRouter,
  organization: organizationRouter,
  organizations: organizationsRouter,
  pages: pagesRouter,
  platform: platformRouter,
  projects: projectsRouter,
  previews: previewsRouter,
  queue: queueRouter,
  queuedSessions: queuedSessionsRouter,
  resources: resourcesRouter,
  screens: screensRouter,
  services: servicesRouter,
  sessions: sessionsRouter,
  worktrees: worktreesRouter,
  settings: settingsRouter,
  skills: skillsRouter,
  slack: slackRouter,
});

export type AppRouter = typeof appRouter;
