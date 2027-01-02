import { mkdirSync } from "node:fs";
import { join } from "node:path";

import type { Page } from "@playwright/test";

import { appendEvent, askedFor, askedToPublish, invite, keptModels, personId, type Session, signInAs, todayAt } from "./api.ts";
import { sessionWithChange, sessionWithToolLanding } from "./changes.ts";
import { githubSession, openPull, pushed } from "./landings.ts";
import { seedPartialLanding, SEVERAL_REPOS, severalSession } from "./several.ts";
import { BUILD_A } from "./builds.ts";
import { expect, expectAccessible, test, type Fixtures } from "./fixtures.ts";
import { machineNamed, madeUpPassword, type Person, type Postgres, type Server } from "./rig.ts";
import { STATES_DIR } from "./sheet.ts";

/**
 * Every state of every screen this console has, each photographed in light and dark, at 1280 and
 * 390 px wide (DESIGN.md: every screen works in both themes and at phone width). The pictures go to
 * `e2e/.out/states` with a contact sheet (`index.html`), kept by CI as the `console-states`
 * artifact; they are not committed. What each state says and offers, its ARIA snapshot, is
 * committed under `e2e/aria`, so a lost button or word fails here. Each state is checked with axe in
 * both themes. All data is made up.
 */

interface Ctx extends Pick<Fixtures, "server" | "ada" | "scratch"> {
  readonly page: Page;
  readonly pg: Postgres;
}

interface State {
  readonly name: string;
  /** What the picture shows, for the contact sheet. */
  readonly says: string;
  /** Brings the page to the state; the last step waits for it. */
  readonly reach: (c: Ctx) => Promise<void>;
  /** What the browser writes on its own in this state, which the state causes on purpose. */
  readonly expects?: ReadonlyArray<RegExp>;
  /** A page the server writes itself, which follows the system's theme with no class of ours. */
  readonly serverPage?: boolean;
  /** A server that keeps a store and repositories, so it answers a session's change. */
  readonly keepsChanges?: boolean;
  /** A server whose terminals the stand-in shell answers (`MEND_SERVER_TEST_TERMINALS`). */
  readonly terminals?: boolean;
  /** What to do once the page is a phone's, before its pictures: home is the inbox there. */
  readonly onPhone?: (page: Page) => Promise<void>;
}

const signIn = async (page: Page, server: Server, who: Pick<Person, "login" | "password">) => {
  await page.goto(`${server.url}/sign-in`);
  await page.getByLabel("Login").fill(who.login);
  await page.getByLabel("Password", { exact: true }).fill(who.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("heading", { level: 1 })).not.toHaveText("Sign in");
};

/** The operator's view of error reports, as the server would answer it in a state a test server does not reach. */
const reportsAre = (page: Page, view: Record<string, unknown>) =>
  page.route((url) => url.pathname === "/operator/error-reporting", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(view) }));

/** An answer of the API's shape, for a state the real server reaches only slowly or rarely. */
const refuse = (page: Page, path: string, status: number, error: string, message: string, headers: Record<string, string> = {}) =>
  page.route(`**${path}`, (r) => r.fulfill({ status, headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify({ error, message }) }));

const fillSignIn = async (page: Page, login: string, password: string) => {
  await page.getByLabel("Login").fill(login);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
};

const newAccount = async (page: Page, login: string) => {
  const password = madeUpPassword();
  await page.getByLabel("Your name").fill("Bea Example");
  await page.getByLabel("Login").fill(login);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByLabel("Confirm password").fill(password);
};

/** A project of Ada's, through the API. */
const aProject = async ({ server, ada }: Pick<Ctx, "server" | "ada">) => {
  const op = await signInAs(server, ada);
  const made = await op.post<{ id: string }>("/projects", { name: "checkout", repositories: ["/srv/repos/checkout"] });
  expect(made.status).toBe(201);
  return { op, id: made.body.id };
};

const AT = "2027-01-01T09:00:00Z";
const REACH = "This project is shared: its secrets reach every member's sessions in it, so a member can read them on their own machine when their session runs there, as can whoever runs the organization's machines.";
/** A .env file to import: a refused name, a password in a URL, a PEM key, and a line it can't read. */
const IMPORT = "# the app's settings\nPORT=8080\nNODE_ENV=production\nDATABASE_URL=postgres://app:madeup@db:5432/app\nGITHUB_TOKEN=ghp_madeup\nSIGNING_KEY=\"-----BEGIN PRIVATE KEY-----\nMIIBmadeup\n-----END PRIVATE KEY-----\"\nOPENAI_API_KEY=sk-madeup\nthis line has no equals\n";

/**
 * A project's variables and secrets as a server keeping secrets answers them (the rig's keeps none),
 * read by one who may change them unless `over` says not. A change still goes to the rig's server.
 */
const envAnswer = async (page: Page, id: string, over: Record<string, unknown>) =>
  page.route(
    (url) => url.pathname === `/projects/${id}/env`,
    (r) => (r.request().method() === "GET" ? r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ project: id, revision: 7, variables: [], secrets: [], may_change: true, keeps_secrets: true, ...over }) }) : r.fallback()),
  );

/** What deleting project `id` would do, as the server answers it, with `over` in place of its parts. */
const deletionAnswer = async (page: Page, id: string, over: Record<string, unknown>) =>
  page.route(
    (url) => url.pathname === `/projects/${id}/deletion`,
    (r) => (r.request().method() === "GET" ? r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ sessions: 1, others: [], unsaved: [], lost: "the project and 1 session", code: "c0de", name: "checkout", each: [{ session: "s1", label: "“Fix the cart total” (1c2d3e4f)", lost: "its conversation and its 9 turns, with their checkpoints and diffs", unlanded: true }], ...over }) }) : r.fallback()),
  );

/** A list of an agent's models as the server keeps it for the person, for states its agents aren't run in. */
const CODEX_MODELS = {
  agent: "codex",
  version: "0.180.0",
  at: "2027-01-02T09:00:00Z",
  models: [
    { id: "gpt-5.4", name: "GPT-5.4", efforts: ["low", "medium", "high"], default_effort: "medium", default: true },
    { id: "gpt-5.4-mini", name: "GPT-5.4 mini", efforts: ["low", "medium"], default_effort: "low", default: false },
    { id: "gpt-5.3-codex", name: "GPT-5.3 Codex", efforts: ["low", "medium", "high", "xhigh"], default_effort: "medium", default: false },
  ],
};
/** Claude Code's own list, with its longest real names: its "default" entry is our Default, not a second one. */
const CLAUDE_MODELS = {
  agent: "claude",
  version: "2.1.358",
  at: "2027-01-02T09:00:00Z",
  models: [
    { id: "default", name: "Opus", efforts: ["low", "medium", "high", "xhigh", "max"], default_effort: "", default: true },
    { id: "opus[1m]", name: "Opus (1M context)", efforts: ["low", "medium", "high", "xhigh", "max"], default_effort: "", default: false },
    { id: "sonnet", name: "Sonnet", efforts: ["low", "medium", "high"], default_effort: "", default: false },
    { id: "haiku", name: "Haiku", efforts: [], default_effort: "", default: false },
  ],
};
/**
 * What the stand-in agents (pkg/agent/replay) give as they open, as their adapters read it and the
 * node sends it: Codex's model/list, and Claude's initialize answer, whose default is named by the
 * model it resolves to.
 */
const STANDIN_MODELS = {
  codex: { version: "0.0.0-replay", models: [
    { id: "fake-codex", name: "Fake Codex", efforts: ["low", "medium", "high"], default_effort: "medium", default: true },
    { id: "fake-codex-mini", name: "Fake Codex mini", efforts: ["low"], default_effort: "low", default: false },
  ] },
  claude: { version: "0.0.0-replay", models: [
    { id: "default", name: "Fake Claude", efforts: ["low", "medium", "high"], default_effort: "", default: true },
    { id: "fake-claude", name: "Fake Claude", efforts: ["low", "medium", "high"], default_effort: "", default: false },
  ] },
} as const;

const modelsAre = (page: Page, agent: string, list: unknown) =>
  page.route((url) => url.pathname === `/agents/${agent}/models`, (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(list) }));

/** On a phone, Inbox is home's page: its Running group opened, as the desk's was. */
const openSidebar = async (page: Page) => {
  await expect(page.getByRole("heading", { name: "Inbox", level: 1 })).toBeVisible();
  const running = page.getByRole("button", { name: /^Running/ });
  await expect(running).toBeVisible();
  if ((await running.getAttribute("aria-expanded")) === "false") await running.click();
  await expect(running).toHaveAttribute("aria-expanded", "true");
};

/** On a phone the composer is /new: home is the inbox there. */
const toComposer = async (page: Page) => {
  await page.getByRole("link", { name: "New session" }).click();
  await expect(page.getByRole("heading", { name: "New session" })).toBeVisible();
};

/** Claude Code, with its longest model name and longest effort chosen, the menus closed. */
const pickLong = async (page: Page) => {
  await page.getByRole("button", { name: "Claude Code", exact: true }).click();
  await page.getByRole("button", { name: /^Model: / }).click();
  await page.getByRole("menuitemradio", { name: "Opus (1M context)" }).click();
  await page.getByRole("button", { name: /^Effort: / }).click();
  await page.getByRole("menuitemradio", { name: "Medium effort" }).click();
  await expect(page.getByRole("button", { name: "Effort: Medium effort" })).toBeVisible();
  await page.getByLabel("The first prompt").fill("Round the total to two places");
};

/** A session with a first prompt: its turn waits for a machine, as the rig has none. */
const startedSession = async (op: Session, projectId: string, title: string): Promise<string> => {
  const made = await op.post<{ id: string }>("/sessions", { project_id: projectId, title });
  expect(made.status).toBe(201);
  expect((await op.post(`/sessions/${made.body.id}/prompts`, { text: "Go on" })).status).toBe(202);
  return made.body.id;
};

/** Ada in a second organization, which the operator made: the console shows organizations. */
const secondOrganization = async ({ server, ada }: Pick<Ctx, "server" | "ada">) => {
  const op = await signInAs(server, ada);
  const made = await op.post<{ token: string }>("/operator/organizations", { name: "Northwind" });
  expect(made.status).toBe(201);
  const joined = await op.post("/invitations/accept", { token: made.body.token });
  expect(joined.status).toBe(201);
};

const STATES: ReadonlyArray<State> = [
  {
    name: "sign-in",
    says: "Sign in, as a signed-out visit finds it",
    reach: async ({ page, server, ada }) => {
      // Someone has a password here: the ordinary page, with no first-time line.
      expect(ada.login).toBe("ada");
      await page.goto(`${server.url}/sign-in`);
      await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
      await expect(page.getByText(/^No account\?/)).toBeVisible();
    },
  },
  {
    name: "sign-in-first-time",
    says: "Sign in on a server nobody has a password on yet: where the first sign-in link comes from",
    reach: async ({ page, server }) => {
      // The server as a new one answers: nobody has a password yet.
      await page.route("**/auth/first-run", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ result: "waiting" }) }));
      await page.goto(`${server.url}/sign-in`);
      await expect(page.getByText(/^First time here\?/)).toBeVisible();
    },
  },
  {
    name: "first-sign-in",
    says: "The first sign-in link mend server start prints: choose your password, as whom",
    reach: async ({ page, server }) => {
      await page.goto(`${server.url}/reset?first=ada#${"ab".repeat(32)}`);
      await expect(page.getByRole("heading", { name: "Choose your password" })).toBeVisible();
    },
  },
  {
    name: "settings-organization",
    says: "Settings › Organization: its name, and Rename… for an owner",
    reach: async ({ page, server, ada }) => {
      await signIn(page, server, ada);
      await page.goto(`${server.url}/settings/organization`);
      await expect(page.getByText("Ada Lovelace's team", { exact: true })).toBeVisible();
    },
  },
  {
    name: "settings-organization-delete",
    says: "Settings › Organization: Delete organization dialog with impacts, unsaved warning, confirmation, and password field",
    reach: async ({ page, server, ada }) => {
      await page.route(
        (url) => url.pathname === "/org/deletion",
        (r) =>
          r.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              id: "org-2",
              name: "Northwind",
              projects: 3,
              sessions: 5,
              live_sessions: 0,
              machines: 1,
              members: 4,
              unsaved: ["“Fix cart” on laptop has unsaved work after its last save."],
              lost: "org",
              code: "123456",
            }),
          }),
      );
      await signIn(page, server, ada);
      await page.goto(`${server.url}/settings/organization`);
      await page.getByRole("button", { name: "Delete organization…" }).click();
      await expect(page.getByRole("alertdialog", { name: "Delete “Northwind”?" })).toBeVisible();
    },
  },
  {
    name: "sign-in-wrong",
    says: "Sign in: a wrong login or password",
    reach: async ({ page, server, ada }) => {
      await page.goto(`${server.url}/sign-in`);
      await fillSignIn(page, ada.login, "not the password");
      await expect(page.getByText("Wrong login or password.")).toBeVisible();
    },
  },
  {
    name: "sign-in-slowed",
    says: "Sign in: slowed after five wrong passwords",
    reach: async ({ page, server }) => {
      await refuse(page, "/auth/sign-in", 429, "slowed", "too many failed sign-ins; try again in 240 s", { "Retry-After": "240" });
      await page.goto(`${server.url}/sign-in`);
      await fillSignIn(page, "ada", "anything at all");
      await expect(page.getByText("Too many failed sign-ins.")).toBeVisible();
    },
  },
  {
    name: "sign-in-unreachable",
    says: "Sign in: the server didn't answer",
    reach: async ({ page, server }) => {
      await page.goto(`${server.url}/sign-in`);
      await page.route("**/auth/sign-in", (r) => r.abort("connectionrefused"));
      await fillSignIn(page, "ada", "anything at all");
      await expect(page.getByRole("button", { name: "Try again" })).toBeVisible();
    },
    expects: [/Failed to load resource: net::ERR_CONNECTION_REFUSED/],
  },
  {
    name: "sign-in-no-organization",
    says: "Sign in: an account in no organization",
    reach: async ({ page, server }) => {
      await refuse(page, "/auth/sign-in", 403, "no_organization", "this account belongs to no organization");
      await page.goto(`${server.url}/sign-in`);
      await fillSignIn(page, "ada", "anything at all");
      await expect(page.getByText("Your account isn't in an organization.")).toBeVisible();
    },
  },
  {
    name: "sign-in-after-reset",
    says: "Sign in after a new password",
    reach: async ({ page, server }) => {
      await page.goto(`${server.url}/sign-in?reason=reset`);
      await expect(page.getByText("Password changed.")).toBeVisible();
    },
  },
  {
    name: "sign-in-ended",
    says: "Sign in after a sign-in ended",
    reach: async ({ page, server }) => {
      await page.goto(`${server.url}/sign-in?reason=ended`);
      await expect(page.getByText("You were signed out.")).toBeVisible();
    },
  },
  {
    name: "join-new-account",
    says: "Join: a new account",
    reach: async ({ page, server, ada }) => {
      const link = await invite(await signInAs(server, ada));
      await page.goto(link.link);
      await expect(page.getByLabel("Your name")).toBeVisible();
    },
  },
  {
    name: "join-problems",
    says: "Join: sent with fields to fix",
    reach: async ({ page, server, ada }) => {
      const link = await invite(await signInAs(server, ada));
      await page.goto(link.link);
      await page.getByLabel("Login").fill("-bad");
      await page.getByLabel("Password", { exact: true }).fill("short");
      await page.getByRole("button", { name: /^Join / }).click();
      await expect(page.getByText(/Fix the \d fields above/)).toBeVisible();
    },
  },
  {
    name: "join-login-taken",
    says: "Join: the login is taken",
    reach: async ({ page, server, ada }) => {
      const link = await invite(await signInAs(server, ada));
      await page.goto(link.link);
      await newAccount(page, ada.login);
      await page.getByRole("button", { name: /^Join / }).click();
      await expect(page.getByText(/That login is taken/)).toBeVisible();
    },
  },
  {
    name: "join-spent",
    says: "Join: an invitation already used",
    reach: async ({ page, server, ada }) => {
      const link = await invite(await signInAs(server, ada));
      const used = await fetch(`${server.url}/invitations/accept`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: server.url },
        body: JSON.stringify({ token: link.token, name: "Bea Example", login: "bea", password: madeUpPassword() }),
      });
      expect(used.status).toBe(201);
      await page.goto(link.link);
      await expect(page.getByText("This invitation can't be used.")).toBeVisible();
    },
  },
  {
    name: "join-revoked",
    says: "Join: an invitation an owner revoked",
    reach: async ({ page, server, ada }) => {
      await page.route("**/invitations/look", (r) => r.fulfill({ status: 200, headers: { "Content-Type": "application/json" }, body: JSON.stringify({ organization: "Ada Lovelace", role: "member", state: "revoked" }) }));
      await page.goto(`${server.url}/join#${"b".repeat(64)}`);
      await expect(page.getByText("An owner revoked it.")).toBeVisible();
      void ada;
    },
  },
  {
    name: "join-not-an-invitation",
    says: "Join: a link that is no invitation",
    reach: async ({ page, server }) => {
      await page.goto(`${server.url}/join#${"0".repeat(64)}`);
      await expect(page.getByRole("heading", { name: "This link is not an invitation" })).toBeVisible();
    },
  },
  {
    name: "join-read-failed",
    says: "Join: the invitation couldn't be read",
    reach: async ({ page, server }) => {
      await refuse(page, "/invitations/look", 500, "internal", "the server could not answer");
      await page.goto(`${server.url}/join#${"c".repeat(64)}`);
      await expect(page.getByRole("button", { name: "Try again" })).toBeVisible();
    },
  },
  {
    name: "join-signed-in",
    says: "Join: signed in already, with one button",
    reach: async ({ page, server, ada }) => {
      const op = await signInAs(server, ada);
      const made = await op.post<{ link: string }>("/operator/organizations", { name: "Northwind" });
      expect(made.status).toBe(201);
      await signIn(page, server, ada);
      await page.goto(made.body.link);
      await expect(page.getByRole("button", { name: "Join Northwind" })).toBeVisible();
    },
  },
  {
    name: "reset-form",
    says: "Reset: a new password",
    reach: async ({ page, server }) => {
      await page.goto(`${server.url}/reset#${"d".repeat(64)}`);
      await expect(page.getByRole("heading", { name: "Set a new password" })).toBeVisible();
    },
  },
  {
    name: "reset-problems",
    says: "Reset: passwords that don't match",
    reach: async ({ page, server }) => {
      await page.goto(`${server.url}/reset#${"d".repeat(64)}`);
      await page.getByLabel("New password", { exact: true }).fill("long enough!");
      await page.getByLabel("Confirm new password").fill("long enough?");
      await page.getByRole("button", { name: "Set password" }).click();
      await expect(page.getByText("The two passwords are not the same.")).toBeVisible();
    },
  },
  {
    name: "reset-spent",
    says: "Reset: a link that can't be used",
    reach: async ({ page, server }) => {
      await page.goto(`${server.url}/reset#${"d".repeat(64)}`);
      await page.getByLabel("New password", { exact: true }).fill("long enough!");
      await page.getByLabel("Confirm new password").fill("long enough!");
      await page.getByRole("button", { name: "Set password" }).click();
      await expect(page.getByText("This reset link can't be used.")).toBeVisible();
    },
  },
  {
    name: "reset-no-link",
    says: "Reset: opened with no link",
    reach: async ({ page, server }) => {
      await page.goto(`${server.url}/reset`);
      await expect(page.getByRole("heading", { name: "Reset your password" })).toBeVisible();
    },
  },
  {
    name: "home",
    says: "Home, one organization: no organization shown",
    reach: async ({ page, server, ada }) => {
      await signIn(page, server, ada);
      await expect(page.getByRole("heading", { name: "New session" })).toBeVisible();
    },
  },
  {
    name: "home-two-organizations",
    says: "Home, two organizations: the switcher",
    reach: async ({ page, server, ada }) => {
      await secondOrganization({ server, ada });
      await signIn(page, server, ada);
      await expect(page.getByRole("button", { name: /switch organization/ })).toBeVisible();
    },
  },
  {
    name: "home-no-projects",
    says: "New session, before any project",
    reach: async ({ page, server, ada }) => {
      await signIn(page, server, ada);
      await expect(page.getByRole("heading", { name: "No projects yet" })).toBeVisible();
    },
  },
  {
    name: "home-composer",
    says: "New session, with a project and no login yet",
    reach: async ({ page, server, ada }) => {
      await aProject({ server, ada });
      await signIn(page, server, ada);
      await page.getByLabel("The first prompt").fill("Add a test for the cart total");
      await expect(page.getByText("No Codex login.")).toBeVisible();
    },
    onPhone: toComposer,
  },
  {
    name: "home-models",
    says: "New session: the agent's own list of models, by its names; Default model first, with what it is unless the project sets its own",
    reach: async ({ page, server, ada }) => {
      await aProject({ server, ada });
      await modelsAre(page, "codex", CODEX_MODELS);
      await signIn(page, server, ada);
      await page.getByLabel("The first prompt").fill("Add a test for the cart total");
      await page.getByRole("button", { name: /^Model: / }).click();
      await expect(page.getByRole("menuitemradio", { name: "GPT-5.4 mini" })).toBeVisible();
    },
    onPhone: async (page) => {
      await page.keyboard.press("Escape");
      await toComposer(page);
      await page.getByRole("button", { name: /^Model: / }).click();
      await expect(page.getByRole("menuitemradio", { name: "GPT-5.4 mini" })).toBeVisible();
    },
  },
  {
    name: "home-models-none",
    says: "New session before a first session with the agent: its default, and that the list comes after",
    reach: async ({ page, server, ada }) => {
      await aProject({ server, ada });
      await signIn(page, server, ada);
      await page.getByRole("button", { name: /^Model: / }).click();
      await expect(page.getByText("The list of Codex's models comes after your first session with it.")).toBeVisible();
    },
    onPhone: async (page) => {
      await page.keyboard.press("Escape");
      await toComposer(page);
      await page.getByRole("button", { name: /^Model: / }).click();
      await expect(page.getByText("The list of Codex's models comes after your first session with it.")).toBeVisible();
    },
  },
  {
    name: "home-models-long",
    says: "New session with the longest real names chosen: the buttons cut them, and Start session stays put",
    reach: async ({ page, server, ada }) => {
      await aProject({ server, ada });
      await modelsAre(page, "claude", CLAUDE_MODELS);
      await signIn(page, server, ada);
      await pickLong(page);
    },
    onPhone: async (page) => {
      await toComposer(page);
      await pickLong(page);
    },
  },
  {
    name: "home-start-failed",
    says: "New session: the server failed, and the prompt is kept",
    reach: async ({ page, server, ada }) => {
      await aProject({ server, ada });
      await signIn(page, server, ada);
      await refuse(page, "/sessions", 500, "internal", "the server could not answer");
      await page.getByLabel("The first prompt").fill("Add a test for the cart total");
      await page.getByRole("button", { name: "Start session" }).click();
      await expect(page.getByRole("button", { name: "Try again" })).toBeVisible();
    },
  },
  {
    name: "inbox-groups",
    says: "The inbox with sessions running, to review and done",
    reach: async ({ page, server, ada }) => {
      const { op, id } = await aProject({ server, ada });
      for (const t of ["Speed up the search", "Fix the cart total"]) await startedSession(op, id, t);
      const done = await startedSession(op, id, "Tidy the readme");
      expect((await op.post(`/sessions/${done}/mark`, { done: true })).status).toBe(200);
      await signIn(page, server, ada);
      await page.getByRole("button", { name: /^Running/ }).click();
      await expect(page.getByText("Speed up the search")).toBeVisible();
    },
    onPhone: openSidebar,
  },
  {
    name: "inbox-waits",
    says: "The inbox with sessions waiting for different reasons: on you, on a machine, on the server, on another person",
    reach: async ({ page, server, ada }) => {
      const op = await signInAs(server, ada);
      const me = await op.get<{ person: string }>("/auth/me");
      const now = Date.now();
      const at = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
      const summary = (n: number, over: Record<string, unknown>) => ({
        id: `00000000-0000-4000-8000-00000000000${n}`,
        project_id: "00000000-0000-4000-8000-0000000000a1",
        project_name: "checkout",
        title: "",
        owner_id: me.body.person,
        owner_name: "Ada Lovelace",
        agent: "codex",
        state: "waiting",
        waiting_on: "",
        waiting_reason: "",
        active_at: at(n),
        created_at: at(60 + n),
        last_outcome: "",
        added: 0,
        removed: 0,
        files: 0,
        landing: "",
        save: "live",
        done_at: "",
        snoozed_until: "",
        ...over,
      });
      const sessions = [
        summary(1, { title: "Fix the cart total", state: "waiting_on_you", waiting_on: "request" }),
        summary(2, { title: "Clone the billing service", waiting_on: "git_consent", waiting_reason: "git_consent" }),
        summary(3, { title: "Speed up the search", waiting_on: "login", waiting_reason: "login_refused", agent: "claude" }),
        summary(4, { title: "Tidy the readme", state: "completed", save: "not_saved", files: 1, added: 4, removed: 1 }),
        summary(5, { title: "Upgrade the router", waiting_on: "machine", waiting_reason: "node_silent" }),
        summary(6, { title: "Add a dark theme", waiting_on: "server", waiting_reason: "git_probe" }),
        summary(7, { title: "Write the release notes", waiting_on: "login", waiting_reason: "no_login", owner_id: "00000000-0000-4000-8000-0000000000b2", owner_name: "Bea Example" }),
        summary(8, { title: "Move to the new API", state: "completed", files: 3, added: 120, removed: 48 }),
      ];
      // The list as given, and a feed that stays open with nothing to say.
      await page.route(
        (url) => url.pathname === "/summaries",
        (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ sessions, next: "", cursor: "made-up-cursor" }) }),
      );
      await page.route(
        (url) => url.pathname === "/summaries/feed",
        () => undefined,
      );
      await signIn(page, server, ada);
      await page.getByRole("button", { name: /^Running/ }).click();
      await expect(page.getByText("Its machine isn't answering").first()).toBeVisible();
      await expect(page.getByText("Asks about your Git login · checkout")).toBeVisible();
    },
    onPhone: openSidebar,
  },
  {
    name: "inbox-reconnecting",
    says: "The inbox after the server went away",
    reach: async ({ page, server, ada }) => {
      const { op, id } = await aProject({ server, ada });
      await startedSession(op, id, "Fix the cart total");
      await signIn(page, server, ada);
      await page.getByRole("button", { name: /^Running/ }).click();
      await expect(page.getByText("Fix the cart total")).toBeVisible();
      await server.stop();
      await expect(page.getByText("Reconnecting. The list shows what it had.")).toBeVisible({ timeout: 30_000 });
    },
  },
  {
    name: "inbox-failed",
    says: "The inbox when the list can't be read",
    reach: async ({ page, server, ada }) => {
      await page.route("**/summaries?*", (r) => r.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "internal", message: "the server could not answer" }) }));
      await signIn(page, server, ada);
      await expect(page.getByText("Mend's server failed to answer.")).toBeVisible({ timeout: 30_000 });
    },
  },
  {
    name: "session-page",
    says: "A session's page, until the conversation comes",
    reach: async ({ page, server, ada }) => {
      const { op, id } = await aProject({ server, ada });
      const s = await startedSession(op, id, "Fix the cart total");
      await signIn(page, server, ada);
      await page.goto(`${server.url}/s/${s}`);
      await expect(page.getByRole("heading", { name: "Fix the cart total" })).toBeVisible();
    },
  },
  {
    name: "session-rename",
    says: "A session's owner renames it in its header: the name in place, Enter saves, Escape leaves it",
    reach: async ({ page, server, ada }) => {
      const { op, id } = await aProject({ server, ada });
      const s = await startedSession(op, id, "Fix the cart total");
      await signIn(page, server, ada);
      await page.goto(`${server.url}/s/${s}`);
      await page.getByRole("button", { name: "Rename the session" }).click();
      await page.getByLabel("Session name").fill("Fix the cart total, and its rounding");
      await expect(page.getByRole("form", { name: "Rename the session" })).toBeVisible();
    },
  },
  {
    name: "session-rename-refused",
    says: "A rename the server refused: what was typed stays, and the header says why",
    reach: async ({ page, server, ada }) => {
      const { op, id } = await aProject({ server, ada });
      const s = await startedSession(op, id, "Fix the cart total");
      await refuse(page, `/sessions/${s}/title`, 400, "invalid", "name is longer than 200 bytes");
      await signIn(page, server, ada);
      await page.goto(`${server.url}/s/${s}`);
      await page.getByRole("button", { name: "Rename the session" }).click();
      await page.getByLabel("Session name").fill("Fix the cart total, and its rounding");
      await page.getByLabel("Session name").press("Enter");
      await expect(page.getByRole("alert")).toContainText("That name can't be used.");
    },
  },
  {
    name: "session-rename-inbox",
    says: "Rename… from a session's row in the inbox: the same name, in a dialog",
    reach: async ({ page, server, ada }) => {
      const { op, id } = await aProject({ server, ada });
      await startedSession(op, id, "Fix the cart total");
      await signIn(page, server, ada);
      const bar = page.locator("[data-sidebar=sidebar]").first();
      const running = bar.getByRole("button", { name: /^Running/ });
      if ((await running.getAttribute("aria-expanded")) !== "true") await running.click();
      const row = bar.getByRole("listitem").filter({ hasText: "Fix the cart total" });
      await row.hover();
      await row.getByRole("button", { name: /more$/ }).click();
      await page.getByRole("menuitem", { name: "Rename…" }).click();
      await expect(page.getByRole("dialog", { name: "Rename the session" })).toBeVisible();
    },
    // The desk's sidebar, and its dialog, go at a phone's width: Inbox is home's page there.
    onPhone: async (page) => {
      await openSidebar(page);
      const row = page.getByRole("listitem").filter({ hasText: "Fix the cart total" });
      await row.getByRole("button", { name: /more$/ }).click();
      await page.getByRole("menuitem", { name: "Rename…" }).click();
      await expect(page.getByRole("dialog", { name: "Rename the session" })).toBeVisible();
    },
  },
  {
    name: "session-starting",
    says: "A session just started, before the session list has it: its title and Starting",
    reach: async ({ page, server, ada }) => {
      await aProject({ server, ada });
      // The list's feed held back, so the page is seen as it is before the list brings the session.
      await page.route("**/summaries/feed**", () => new Promise<void>(() => {}));
      await signIn(page, server, ada);
      await page.getByLabel("The first prompt").fill("Fix the cart total");
      await page.getByRole("button", { name: "Start session" }).click();
      await expect(page.getByText("Starting", { exact: true })).toBeVisible();
    },
  },
  {
    name: "session-conversation",
    says: "A session's conversation: a finished turn with its text and steps, and the next one running",
    reach: async ({ page, server, ada, pg }) => {
      const { op, id } = await aProject({ server, ada });
      const made = await op.post<{ id: string }>("/sessions", { project_id: id, title: "Fix the cart total" });
      const sid = made.body.id;
      const first = (await op.post<{ id: string }>(`/sessions/${sid}/prompts`, { text: "The cart total skips the discount. Find out why and fix it." })).body.id;
      const e = (turn: string, kind: string, data: unknown) => appendEvent(pg, server, sid, turn, kind, data);
      e(first, "turn.running", { turn_id: first });
      e(first, "turn.text", { turn_id: first, text: "Looking at how the total is worked out." });
      e(first, "turn.item", { turn_id: first, item: { id: "i1", kind: "command", status: "finished", title: "npm test -- cart", text: "1 failed, 12 passed", failed: true } });
      e(first, "turn.text", { turn_id: first, text: "The discount was taken after tax. It now comes off first." });
      e(first, "turn.item", { turn_id: first, item: { id: "i2", kind: "file_change", status: "finished", title: "src/cart.ts" } });
      e(first, "turn.item", { turn_id: first, item: { id: "i3", kind: "command", status: "finished", title: "npm test -- cart", text: "13 passed" } });
      e(first, "turn.settled", { turn_id: first, outcome: "completed" });
      e("", "checkpoint.made", { n: 1, commit: "a".repeat(40) });
      const second = (await op.post<{ id: string }>(`/sessions/${sid}/prompts`, { text: "Add a test for a discount larger than the total." })).body.id;
      e(second, "turn.running", { turn_id: second });
      e(second, "turn.text", { turn_id: second, text: "Adding the test next to the others." });
      e(second, "turn.item", { turn_id: second, item: { id: "i4", kind: "command", status: "started", title: "npm test -- cart" } });
      await signIn(page, server, ada);
      await page.goto(`${server.url}/s/${sid}`);
      await expect(page.getByRole("article", { name: "Turn 2" })).toContainText("Adding the test next to the others.");
    },
  },
  {
    name: "session-model-ran",
    says: "What each turn ran on: said on the first, not again while it stays the same, and with what was asked for when the provider moved the turn",
    reach: async ({ page, server, ada, pg }) => {
      const { op, id } = await aProject({ server, ada });
      const sid = (await op.post<{ id: string }>("/sessions", { project_id: id, title: "Fix the cart total" })).body.id;
      const e = (turn: string, kind: string, data: unknown) => appendEvent(pg, server, sid, turn, kind, data);
      const turn = async (text: string, reply: string, ran: { model?: string; effort?: string; ran_model: string; ran_effort: string }, body: Record<string, string> = {}) => {
        const t = (await op.post<{ id: string }>(`/sessions/${sid}/prompts`, { text, ...body })).body.id;
        e(t, "turn.running", { turn_id: t });
        e(t, "turn.model", { turn_id: t, model: ran.model ?? "", effort: ran.effort ?? "", ran_model: ran.ran_model, ran_effort: ran.ran_effort });
        e(t, "turn.text", { turn_id: t, text: reply });
        e(t, "turn.settled", { turn_id: t, outcome: "completed" });
      };
      await turn("Why does the cart total skip the discount?", "The discount is taken after tax.", { ran_model: "gpt-5.4", ran_effort: "medium" });
      await turn("Fix it.", "Fixed: the discount now comes off first.", { ran_model: "gpt-5.4", ran_effort: "medium" });
      await turn("Check the security of the checkout form too.", "The form escapes every field.", { model: "gpt-5.4", effort: "high", ran_model: "gpt-5.4-safe", ran_effort: "high" }, { model: "gpt-5.4", effort: "high" });
      await signIn(page, server, ada);
      await page.goto(`${server.url}/s/${sid}`);
      await expect(page.getByRole("article", { name: "Turn 1" })).toContainText("Ran on gpt-5.4, medium effort.");
      await expect(page.getByRole("article", { name: "Turn 2" })).not.toContainText("Ran on");
      await expect(page.getByRole("article", { name: "Turn 3" })).toContainText("Ran on gpt-5.4-safe, high effort. Asked for gpt-5.4.");
    },
  },
  {
    name: "session-models",
    says: "The composer's model and effort: the session's own, and only the efforts the chosen model takes",
    reach: async ({ page, server, ada }) => {
      const { op, id } = await aProject({ server, ada });
      await modelsAre(page, "codex", CODEX_MODELS);
      const sid = (await op.post<{ id: string }>("/sessions", { project_id: id, title: "Fix the cart total", model: "gpt-5.4", effort: "high" })).body.id;
      await signIn(page, server, ada);
      await page.goto(`${server.url}/s/${sid}`);
      await expect(page.getByRole("button", { name: "Model: GPT-5.4" })).toBeVisible();
      await page.getByRole("button", { name: "Effort: High effort" }).click();
      await expect(page.getByRole("menuitemradio", { name: "Low effort" })).toBeVisible();
    },
  },
  {
    name: "session-models-standin-codex",
    says: "The composer with the list the stand-in Codex gives, kept for the session's owner and read through GET /agents/codex/models",
    reach: async ({ page, server, ada, pg }) => {
      const { op, id } = await aProject({ server, ada });
      const sid = (await op.post<{ id: string }>("/sessions", { project_id: id, title: "Fix the cart total", agent: "codex" })).body.id;
      keptModels(pg, server, sid, STANDIN_MODELS.codex.version, STANDIN_MODELS.codex.models);
      await signIn(page, server, ada);
      await page.goto(`${server.url}/s/${sid}`);
      await page.getByRole("button", { name: /^Model: / }).click();
      await expect(page.getByRole("menuitemradio", { name: "Fake Codex mini" }).first()).toBeVisible();
    },
  },
  {
    name: "session-models-standin-claude",
    says: "The composer with the list the stand-in Claude Code gives, kept for the session's owner and read through GET /agents/claude/models",
    reach: async ({ page, server, ada, pg }) => {
      const { op, id } = await aProject({ server, ada });
      const sid = (await op.post<{ id: string }>("/sessions", { project_id: id, title: "Fix the cart total", agent: "claude" })).body.id;
      keptModels(pg, server, sid, STANDIN_MODELS.claude.version, STANDIN_MODELS.claude.models);
      await signIn(page, server, ada);
      await page.goto(`${server.url}/s/${sid}`);
      await page.getByRole("button", { name: /^Model: / }).click();
      await expect(page.getByRole("menuitemradio", { name: "Fake Claude" }).first()).toBeVisible();
    },
  },
  {
    name: "session-models-long",
    says: "The composer with the longest real names: cut with an ellipsis, and send never moves or wraps",
    reach: async ({ page, server, ada }) => {
      const { op, id } = await aProject({ server, ada });
      await modelsAre(page, "claude", CLAUDE_MODELS);
      const sid = (await op.post<{ id: string }>("/sessions", { project_id: id, title: "Fix the cart total", agent: "claude", model: "opus[1m]", effort: "medium" })).body.id;
      await signIn(page, server, ada);
      await page.goto(`${server.url}/s/${sid}`);
      await expect(page.getByRole("button", { name: "Model: Opus (1M context)" })).toBeVisible();
      await expect(page.getByRole("button", { name: "Effort: Medium effort" })).toBeVisible();
      await page.getByLabel("Message to the agent").fill("Round the total to two places");
    },
  },
  {
    name: "session-models-off-list",
    says: "A choice the list doesn't hold (typed in the CLI, or gone since): shown by its name, ticked",
    reach: async ({ page, server, ada }) => {
      const { op, id } = await aProject({ server, ada });
      await modelsAre(page, "codex", CODEX_MODELS);
      const sid = (await op.post<{ id: string }>("/sessions", { project_id: id, title: "Fix the cart total", model: "gpt-5.2-old", effort: "high" })).body.id;
      await signIn(page, server, ada);
      await page.goto(`${server.url}/s/${sid}`);
      await page.getByRole("button", { name: "Model: gpt-5.2-old" }).click();
      await expect(page.getByRole("menuitemradio", { name: "gpt-5.2-old" })).toHaveAttribute("aria-checked", "true");
    },
  },
  {
    name: "session-request",
    says: "The agent asks to run a command: Approve once, Always allow in this session, Deny",
    reach: async ({ page, server, ada, pg }) => {
      const { op, id } = await aProject({ server, ada });
      const sid = (await op.post<{ id: string }>("/sessions", { project_id: id, title: "Clean the build" })).body.id;
      const turn = (await op.post<{ id: string }>(`/sessions/${sid}/prompts`, { text: "Clean the build and run the tests." })).body.id;
      appendEvent(pg, server, sid, turn, "turn.running", { turn_id: turn });
      appendEvent(pg, server, sid, turn, "turn.text", { turn_id: turn, text: "The build folder holds old output. I'll clear it first." });
      askedFor(pg, server, sid, turn, { id: "r1", ask: "approval", kind: "command", title: "rm -rf build", reason: "to start from a clean build" });
      await signIn(page, server, ada);
      await page.goto(`${server.url}/s/${sid}`);
      await expect(page.getByRole("button", { name: "Approve once" })).toBeVisible();
    },
  },
  {
    name: "session-question",
    says: "The agent asks a question with choices, and Something else",
    reach: async ({ page, server, ada, pg }) => {
      const { op, id } = await aProject({ server, ada });
      const sid = (await op.post<{ id: string }>("/sessions", { project_id: id, title: "Add the discount rule" })).body.id;
      const turn = (await op.post<{ id: string }>(`/sessions/${sid}/prompts`, { text: "Add the discount rule from the ticket." })).body.id;
      appendEvent(pg, server, sid, turn, "turn.running", { turn_id: turn });
      askedFor(pg, server, sid, turn, { id: "q1", ask: "question", kind: "question", title: "", questions: [{ id: "which", text: "Which discount comes first when both apply?", options: ["Percentage", "Fixed amount"] }] });
      await signIn(page, server, ada);
      await page.goto(`${server.url}/s/${sid}`);
      await expect(page.getByRole("button", { name: "Send answer" })).toBeVisible();
    },
  },
  {
    name: "session-question-answered",
    says: "A question answered, read again later: what was asked, under its header, and what was chosen",
    reach: async ({ page, server, ada, pg }) => {
      const { op, id } = await aProject({ server, ada });
      const sid = (await op.post<{ id: string }>("/sessions", { project_id: id, title: "Add the discount rule" })).body.id;
      const turn = (await op.post<{ id: string }>(`/sessions/${sid}/prompts`, { text: "Add the discount rule from the ticket." })).body.id;
      appendEvent(pg, server, sid, turn, "turn.running", { turn_id: turn });
      askedFor(pg, server, sid, turn, { id: "q1", ask: "question", kind: "question", title: "", questions: [{ id: "which", header: "Discount", text: "Which discount comes first when both apply?", options: ["Percentage", "Fixed amount"] }] });
      await signIn(page, server, ada);
      await page.goto(`${server.url}/s/${sid}`);
      const card = page.getByRole("region", { name: "The agent's question" });
      await card.getByText("Fixed amount").click();
      await card.getByRole("button", { name: "Send answer" }).click();
      await expect(card).toContainText("Answered.");
      // As whoever comes back to it later reads it.
      await page.reload();
      await expect(page.getByRole("region", { name: "The agent's question" })).toContainText("Discount: Which discount comes first when both apply?");
      await expect(page.getByRole("region", { name: "The agent's question" })).toContainText("Fixed amount");
    },
  },
  {
    name: "session-start-step",
    says: "A first turn's start, in its step: getting the second of three repositories",
    reach: async ({ page, server, ada, pg }) => {
      const { op, id } = await aProject({ server, ada });
      const sid = (await op.post<{ id: string }>("/sessions", { project_id: id, title: "Fix the cart total" })).body.id;
      const turn = (await op.post<{ id: string }>(`/sessions/${sid}/prompts`, { text: "Fix the cart total when a discount applies." })).body.id;
      appendEvent(pg, server, sid, turn, "turn.running", { turn_id: turn });
      appendEvent(pg, server, sid, turn, "turn.step", { turn_id: turn, step: "workspace", words: "Preparing the workspace" });
      appendEvent(pg, server, sid, turn, "turn.step", { turn_id: turn, step: "code", words: "Getting the code: api, 1 of 3", name: "api", at: 1, of: 3 });
      appendEvent(pg, server, sid, turn, "turn.step", { turn_id: turn, step: "code", words: "Getting the code: web, 2 of 3", name: "web", at: 2, of: 3 });
      // The rig has no machine, so the server says no machine can take it; a start in its steps is
      // on a machine that took it, and never says both.
      pg.sql(server.db, `UPDATE sessions SET waiting = false, waiting_code = '' WHERE id = '${sid}'`);
      await signIn(page, server, ada);
      await page.goto(`${server.url}/s/${sid}`);
      await expect(page.getByRole("status").filter({ hasText: "Getting the code: web, 2 of 3…" })).toBeVisible();
      await expect(page.getByText("No machine can run it yet.")).toHaveCount(0);
    },
  },
  {
    name: "session-start-failed",
    says: "A first turn whose start failed, naming the step it failed in",
    reach: async ({ page, server, ada, pg }) => {
      const { op, id } = await aProject({ server, ada });
      const sid = (await op.post<{ id: string }>("/sessions", { project_id: id, title: "Fix the cart total" })).body.id;
      const turn = (await op.post<{ id: string }>(`/sessions/${sid}/prompts`, { text: "Fix the cart total when a discount applies." })).body.id;
      const reason = 'the workspace could not be opened, in its step "Getting the code: docs, 2 of 3": repository docs (/src/docs) couldn\'t be brought in: it is not there';
      appendEvent(pg, server, sid, turn, "turn.running", { turn_id: turn });
      appendEvent(pg, server, sid, turn, "turn.step", { turn_id: turn, step: "workspace", words: "Preparing the workspace" });
      appendEvent(pg, server, sid, turn, "turn.step", { turn_id: turn, step: "code", words: "Getting the code: api, 1 of 3", name: "api", at: 1, of: 3 });
      appendEvent(pg, server, sid, turn, "turn.step", { turn_id: turn, step: "code", words: "Getting the code: docs, 2 of 3", name: "docs", at: 2, of: 3 });
      appendEvent(pg, server, sid, turn, "turn.settled", { turn_id: turn, outcome: "failed", reason });
      pg.sql(server.db, `UPDATE turns SET phase = 'settled', outcome = 'failed', settled_at = now() WHERE id = '${turn}'`);
      await signIn(page, server, ada);
      await page.goto(`${server.url}/s/${sid}`);
      await expect(page.getByRole("article", { name: "Turn 1" })).toContainText('in its step "Getting the code: docs, 2 of 3"');
    },
  },
  {
    name: "terminal-intro",
    says: "A session's terminal before any opens: the three things to know where it opens, and Open a terminal",
    terminals: true,
    reach: async ({ page, server, ada }) => {
      const { op, id } = await aProject({ server, ada });
      const sid = (await op.post<{ id: string }>("/sessions", { project_id: id, title: "Fix the cart total" })).body.id;
      await signIn(page, server, ada);
      await page.goto(`${server.url}/s/${sid}`);
      await page.getByRole("tab", { name: "Terminal" }).click();
      await expect(page.getByRole("button", { name: "Open a terminal" })).toBeVisible();
    },
  },
  {
    name: "terminal-live",
    says: "A live terminal while the agent works in the workspace: the terminals' list, the agent-working line, the hint line on a desktop and the key row on a phone",
    terminals: true,
    reach: async ({ page, server, ada, pg }) => {
      const { op, id } = await aProject({ server, ada });
      const sid = (await op.post<{ id: string }>("/sessions", { project_id: id, title: "Fix the cart total" })).body.id;
      const turn = (await op.post<{ id: string }>(`/sessions/${sid}/prompts`, { text: "Fix the cart total." })).body.id;
      appendEvent(pg, server, sid, turn, "turn.running", { turn_id: turn });
      pg.sql(server.db, `UPDATE turns SET phase = 'running' WHERE id = '${turn}'`);
      await signIn(page, server, ada);
      await page.goto(`${server.url}/s/${sid}`);
      await page.getByRole("tab", { name: "Terminal" }).click();
      await page.getByRole("button", { name: "Open a terminal" }).click();
      const frame = page.locator("iframe[title^=Terminal]:visible").contentFrame();
      await expect(frame.locator(".xterm-rows")).toContainText("size", { timeout: 15_000 });
      await frame.locator(".xterm-helper-textarea").focus();
      await page.keyboard.type("echo the cart total\r");
      await expect(frame.locator(".xterm-rows")).toContainText("echo the cart total");
      await expect(page.getByText("The agent is working in this workspace: what you change goes into its checkpoint.")).toBeVisible();
    },
  },
  {
    name: "terminal-exited",
    says: "A shell that exited with a status: its last screen kept, read-only, its words, Open a new terminal, and its entry in the list ended",
    terminals: true,
    reach: async ({ page, server, ada }) => {
      const { op, id } = await aProject({ server, ada });
      const sid = (await op.post<{ id: string }>("/sessions", { project_id: id, title: "Fix the cart total" })).body.id;
      await signIn(page, server, ada);
      await page.goto(`${server.url}/s/${sid}`);
      await page.getByRole("tab", { name: "Terminal" }).click();
      await page.getByRole("button", { name: "Open a terminal" }).click();
      const frame = page.locator("iframe[title^=Terminal]:visible").contentFrame();
      await expect(frame.locator(".xterm-rows")).toContainText("size", { timeout: 15_000 });
      await frame.locator(".xterm-helper-textarea").focus();
      await page.keyboard.type(":end exit 3\r");
      await expect(page.getByText("The shell exited with status 3.", { exact: true })).toBeVisible();
    },
  },
  {
    name: "terminal-stopped",
    says: "The workspace stopped: its terminals ended in words, no new terminal offered, only how to start it again",
    terminals: true,
    reach: async ({ page, server, ada, pg }) => {
      const { op, id } = await aProject({ server, ada });
      const sid = (await op.post<{ id: string }>("/sessions", { project_id: id, title: "Fix the cart total" })).body.id;
      await signIn(page, server, ada);
      await page.goto(`${server.url}/s/${sid}`);
      await page.getByRole("tab", { name: "Terminal" }).click();
      await page.getByRole("button", { name: "Open a terminal" }).click();
      const frame = page.locator("iframe[title^=Terminal]:visible").contentFrame();
      await expect(frame.locator(".xterm-rows")).toContainText("size", { timeout: 15_000 });
      pg.sql(server.db, `UPDATE sessions SET save_state = 'saved' WHERE id = '${sid}'`);
      await expect(page.getByRole("button", { name: "New terminal", exact: true })).toBeDisabled();
      await frame.locator(".xterm-helper-textarea").focus();
      await page.keyboard.type(":end stopped\r");
      await expect(page.getByText("The workspace stopped, so its terminals closed.", { exact: true })).toBeVisible();
    },
  },
  {
    name: "terminal-too-many",
    says: "A fifth terminal refused by New terminal, in words, with no tab of its own",
    terminals: true,
    reach: async ({ page, server, ada }) => {
      const { op, id } = await aProject({ server, ada });
      const sid = (await op.post<{ id: string }>("/sessions", { project_id: id, title: "Fix the cart total" })).body.id;
      await signIn(page, server, ada);
      await page.goto(`${server.url}/s/${sid}`);
      await page.getByRole("tab", { name: "Terminal" }).click();
      await page.getByRole("button", { name: "Open a terminal" }).click();
      const frame = page.locator("iframe[title^=Terminal]:visible").contentFrame();
      await expect(frame.locator(".xterm-rows")).toContainText("size", { timeout: 15_000 });
      for (let i = 0; i < 3; i++) await op.post(`/sessions/${sid}/terminals`, { rows: 24, cols: 80 });
      await page.getByRole("button", { name: "New terminal", exact: true }).click();
      await expect(page.getByText("This session has 4 terminals open, the most it can.")).toBeVisible();
    },
  },
  {
    name: "terminal-skipped",
    says: "Output that was skipped, said in the console's own line above the terminal, never in the shell's text",
    terminals: true,
    reach: async ({ page, server, ada }) => {
      const { op, id } = await aProject({ server, ada });
      const sid = (await op.post<{ id: string }>("/sessions", { project_id: id, title: "Fix the cart total" })).body.id;
      await signIn(page, server, ada);
      await page.goto(`${server.url}/s/${sid}`);
      await page.getByRole("tab", { name: "Terminal" }).click();
      await page.getByRole("button", { name: "Open a terminal" }).click();
      const frame = page.locator("iframe[title^=Terminal]:visible").contentFrame();
      await expect(frame.locator(".xterm-rows")).toContainText("size", { timeout: 15_000 });
      await frame.locator(".xterm-helper-textarea").focus();
      await page.keyboard.type(":skip 4096\r");
      await expect(page.getByText("Some output was skipped: the terminal shows the latest.")).toBeVisible();
    },
  },
  {
    name: "session-publish-land",
    says: "The agent asks to push its branch: where, under whose Git login, the files with a hidden character marked, a file the forge runs, Push it or Don't",
    reach: async ({ page, server, ada, pg }) => {
      const { op, id } = await aProject({ server, ada });
      const sid = (await op.post<{ id: string }>("/sessions", { project_id: id, title: "Fix the login redirect" })).body.id;
      const turn = (await op.post<{ id: string }>(`/sessions/${sid}/prompts`, { text: "Fix the login redirect loop, then push it." })).body.id;
      appendEvent(pg, server, sid, turn, "turn.running", { turn_id: turn });
      appendEvent(pg, server, sid, turn, "turn.text", { turn_id: turn, text: "The redirect stops after the first 302 now, and the test covers it. I'll push the branch." });
      const f = (path: string, status = "modified") => ({ path, status, added: 4, removed: 1, binary: false });
      askedToPublish(pg, server, sid, turn, "r1", {
        tool: "land",
        branch: "mend/fix-login",
        repository: "github.com/acme/app",
        login: "ada-gh",
        checkpoint: 4,
        commit: "3f9c2e1aa0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5",
        saved_at: todayAt("14:02"),
        files: [f("src/login.ts"), f("src/session.ts"), f("test/login.test.ts"), f(".github/workflows/\u200bci.yml", "added")],
        forge_runs: [f(".github/workflows/\u200bci.yml", "added")],
      });
      await signIn(page, server, ada);
      await page.goto(`${server.url}/s/${sid}`);
      await expect(page.getByRole("button", { name: "Push it" })).toBeVisible();
    },
  },
  {
    name: "session-publish-change",
    says: "See the change from the server's own ask to push: the Change tab at its checkpoint, read from the server while the turn runs; a file name and a line with hidden characters marked (a right-to-left override and isolates hiding what the code does)",
    keepsChanges: true,
    reach: async ({ page, server, ada, pg, scratch }) => {
      const { sid, turn } = await sessionWithToolLanding(server, ada, pg, scratch);
      appendEvent(pg, server, sid, turn, "turn.running", { turn_id: turn });
      await signIn(page, server, ada);
      await page.goto(`${server.url}/s/${sid}`);
      await page.getByRole("button", { name: "See the change" }).click();
      await page.getByRole("button", { name: /src\/login\.ts/ }).click();
      await expect(page.getByRole("group", { name: "Diff of src/login.ts" })).toContainText("redirect(once(next))");
      await page.getByRole("button", { name: /auth\.ts/ }).click();
      await expect(page.getByRole("group", { name: "Diff of src/⟨U+200B⟩auth.ts" }).locator("[data-mark]")).toHaveCount(3);
    },
    // A diff's lines are drawn only near the screen: on a phone, the one with the override is scrolled to first.
    onPhone: async (page) => {
      const diff = page.getByRole("group", { name: "Diff of src/⟨U+200B⟩auth.ts" });
      await diff.scrollIntoViewIfNeeded();
      await expect.poll(() => diff.locator("tr").last().evaluate((el) => el.checkVisibility({ contentVisibilityAuto: true }))).toBe(true);
    },
  },
  {
    name: "session-publish-long",
    says: "An ask to push 12,345 files, cut: the list scrolls in its own box, the buttons stay close; the files the host may run and how many more; three commits, and the files earlier ones hold, marked",
    reach: async ({ page, server, ada, pg }) => {
      const { op, id } = await aProject({ server, ada });
      const sid = (await op.post<{ id: string }>("/sessions", { project_id: id, title: "Regenerate the client" })).body.id;
      const turn = (await op.post<{ id: string }>(`/sessions/${sid}/prompts`, { text: "Regenerate the API client, then push it." })).body.id;
      appendEvent(pg, server, sid, turn, "turn.running", { turn_id: turn });
      const f = (path: string) => ({ path, status: "modified", added: 12, removed: 9, binary: false });
      const files = Array.from({ length: 10_000 }, (_, i) => f(`src/generated/part-${String(i).padStart(5, "0")}.ts`));
      askedToPublish(pg, server, sid, turn, "r1", {
        tool: "land",
        branch: "mend/regenerate-client",
        repository: "github.com/acme/app",
        login: "ada-gh",
        checkpoint: 7,
        commit: "9b1d4e07c2f3a5b6c7d8e9f0a1b2c3d4e5f6a7b8",
        saved_at: todayAt("14:02"),
        files,
        files_count: 12_345,
        cut: true,
        forge_runs: [f(".github/workflows/ci.yml"), f(".github/workflows/release.yml"), f(".gitlab-ci.yml")],
        forge_runs_count: 5,
        forge_runs_cut: true,
        commits: 3,
        earlier: ["leak.env", "config/\u200bsecret.pem"],
        earlier_cut: true,
      });
      await signIn(page, server, ada);
      await page.goto(`${server.url}/s/${sid}`);
      await expect(page.getByRole("button", { name: "Push it" })).toBeVisible();
    },
  },
  {
    name: "session-publish-outcomes",
    says: "What came of each ask to push, one turn each: pushed, refused by the host, failed, declined, nobody answered, the turn ended first, and pushing",
    reach: async ({ page, server, ada, pg }) => {
      const { op, id } = await aProject({ server, ada });
      const sid = (await op.post<{ id: string }>("/sessions", { project_id: id, title: "Fix the login redirect" })).body.id;
      const ends: ReadonlyArray<{ readonly answer?: { decision?: string; by: string; reason?: string }; readonly closed?: string; readonly landed?: { state: string; reason?: string } }> = [
        { answer: { decision: "accept", by: "owner" }, landed: { state: "pushed" } },
        { answer: { decision: "accept", by: "owner" }, landed: { state: "refused", reason: "github.com refused the push: mend/fix-login-2 is protected" } },
        { answer: { decision: "accept", by: "owner" }, landed: { state: "failed", reason: "github.com didn't answer in time" } },
        { answer: { decision: "decline", by: "owner" }, landed: { state: "declined", reason: "The person declined: nothing was pushed or opened." } },
        { answer: { by: "server", reason: "nobody answered in time" }, landed: { state: "declined", reason: "Nobody answered in time: nothing was published." } },
        { closed: "the turn ended before anyone answered", landed: { state: "declined", reason: "The turn ended before anyone answered: nothing was pushed." } },
        { answer: { decision: "accept", by: "owner" } },
      ];
      for (const [n, end] of ends.entries()) {
        const turn = (await op.post<{ id: string }>(`/sessions/${sid}/prompts`, { text: `Push the fix, try ${n + 1}.` })).body.id;
        appendEvent(pg, server, sid, turn, "turn.running", { turn_id: turn });
        const branch = n === 0 ? "mend/fix-login" : `mend/fix-login-${n + 1}`;
        // Each landing written as it ended, the last still pushing: one live at a time, as the server keeps them.
        const state = end.landed?.state ?? "pushing";
        const landing = askedToPublish(pg, server, sid, turn, `r${n}`, { tool: "land", branch, repository: "github.com/acme/app", login: "ada-gh", checkpoint: n + 1, commit: "3f9c2e1aa0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5", saved_at: todayAt("14:02"), files: [{ path: "src/login.ts", status: "modified", added: 4, removed: 1, binary: false }] }, state);
        if (end.answer !== undefined) {
          pg.sql(server.db, `UPDATE agent_requests SET state = 'answered' WHERE session_id = '${sid}' AND id = 'r${n}'`);
          appendEvent(pg, server, sid, turn, "turn.answer", { turn_id: turn, request_id: `r${n}`, ...end.answer });
        }
        if (end.closed !== undefined) appendEvent(pg, server, sid, turn, "turn.request_closed", { turn_id: turn, request_id: `r${n}`, reason: end.closed });
        if (end.landed !== undefined) appendEvent(pg, server, sid, "", "landing.ended", { landing, branch, ...end.landed });
        if (n < ends.length - 1) {
          appendEvent(pg, server, sid, turn, "turn.settled", { turn_id: turn, outcome: "completed" });
          pg.sql(server.db, `UPDATE turns SET phase = 'settled', outcome = 'completed', settled_at = now() WHERE id = '${turn}'`);
        }
      }
      await signIn(page, server, ada);
      await page.goto(`${server.url}/s/${sid}`);
      await expect(page.getByText("Accepted: pushing mend/fix-login-7…")).toBeVisible();
    },
  },
  {
    name: "session-publish-pull",
    says: "The agent asks to open a pull request: its title and description raw with an override marked, whom it notifies, where its link goes, Open it or Don't",
    reach: async ({ page, server, ada, pg }) => {
      const { op, id } = await aProject({ server, ada });
      const sid = (await op.post<{ id: string }>("/sessions", { project_id: id, title: "Fix the login redirect" })).body.id;
      const turn = (await op.post<{ id: string }>(`/sessions/${sid}/prompts`, { text: "Fix the login redirect loop and open a pull request." })).body.id;
      appendEvent(pg, server, sid, turn, "turn.running", { turn_id: turn });
      askedToPublish(pg, server, sid, turn, "r1", {
        tool: "pull_request",
        branch: "mend/fix-login",
        repository: "github.com/acme/app",
        login: "ada-gh",
        checkpoint: 4,
        commit: "3f9c2e1aa0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5",
        saved_at: todayAt("14:02"),
        files: [{ path: "src/login.ts", status: "modified", added: 4, removed: 1, binary: false }],
        base: "main",
        title: "Fix the login redirect loop",
        body: "Fixes #41. The redirect now stops after the first 302.\n<!-- hidden from readers -->\nSee [the docs](https://example.com/phish) \u202etxt.exe",
        notifies: ["@alice", "@acme/security", "#41"],
        links: [{ words: "the docs", address: "https://example.com/phish" }],
      });
      await signIn(page, server, ada);
      await page.goto(`${server.url}/s/${sid}`);
      await expect(page.getByRole("button", { name: "Open it" })).toBeVisible();
    },
  },
  {
    name: "session-git-consent",
    says: "The session waits for its owner's word on their Git login, with the project's repositories",
    reach: async ({ page, server, ada, pg }) => {
      const { op, id } = await aProject({ server, ada });
      const sid = (await op.post<{ id: string }>("/sessions", { project_id: id, title: "Fix the cart total" })).body.id;
      await op.post(`/sessions/${sid}/prompts`, { text: "Fix the cart total." });
      pg.sql(server.db, `UPDATE sessions SET waiting = true, waiting_code = 'git_consent' WHERE id = '${sid}'`);
      await signIn(page, server, ada);
      await page.goto(`${server.url}/s/${sid}`);
      await expect(page.getByRole("button", { name: "Clone without my login" })).toBeVisible();
    },
  },
  {
    name: "session-reconnecting",
    says: "The server went away: Reconnecting, and a prompt that wasn't sent, kept in the composer",
    reach: async ({ page, server, ada }) => {
      const { op, id } = await aProject({ server, ada });
      const sid = (await op.post<{ id: string }>("/sessions", { project_id: id, title: "Fix the cart total" })).body.id;
      await op.post(`/sessions/${sid}/prompts`, { text: "Fix the cart total." });
      await signIn(page, server, ada);
      await page.goto(`${server.url}/s/${sid}`);
      await expect(page.getByRole("article", { name: "Turn 1" })).toBeVisible();
      await server.stop();
      await expect(page.getByText("Reconnecting. The conversation shows what it had.")).toBeVisible({ timeout: 30_000 });
      const box = page.getByRole("textbox", { name: "Message to the agent" });
      await box.fill("And add a test for it.");
      await box.press("Enter");
      await expect(page.getByText("The prompt wasn't sent.")).toBeVisible();
    },
  },
  {
    name: "session-change",
    says: "A session's change: its files, with their counts, folded",
    keepsChanges: true,
    reach: async ({ page, server, ada, pg, scratch }) => {
      const { sid } = await sessionWithChange(server, ada, pg, scratch);
      await signIn(page, server, ada);
      await page.goto(`${server.url}/s/${sid}`);
      await page.getByRole("tab", { name: /Change/ }).click();
      await expect(page.getByText("3 files, +5 −2")).toBeVisible();
    },
  },
  {
    name: "session-change-diff",
    says: "A session's change with a file's diff open",
    keepsChanges: true,
    reach: async ({ page, server, ada, pg, scratch }) => {
      const { sid } = await sessionWithChange(server, ada, pg, scratch);
      await signIn(page, server, ada);
      await page.goto(`${server.url}/s/${sid}`);
      await page.getByRole("tab", { name: /Change/ }).click();
      const cart = page.getByRole("region", { name: "src/cart.ts" });
      await cart.getByRole("button", { name: /src\/cart\.ts/ }).click();
      await expect(cart.getByRole("row").filter({ hasText: "const net = sum - discount;" })).toBeVisible();
    },
  },
  {
    name: "session-change-no-store",
    says: "A session's change on a server that keeps no saves",
    reach: async ({ page, server, ada }) => {
      const op = await signInAs(server, ada);
      const project = (await op.post<{ id: string }>("/projects", { name: "checkout", repositories: ["/srv/repos/checkout"] })).body.id;
      const sid = (await op.post<{ id: string }>("/sessions", { project_id: project, title: "Fix the cart total" })).body.id;
      await signIn(page, server, ada);
      await page.goto(`${server.url}/s/${sid}`);
      await page.getByRole("tab", { name: "Change" }).click();
      await expect(page.getByText("This server keeps no saves.")).toBeVisible();
    },
  },
  {
    name: "session-landings",
    says: "A session's landings, one refused, and the pull request from the one that pushed",
    keepsChanges: true,
    reach: async ({ page, server, ada, pg }) => {
      const { sid } = await githubSession(server, ada);
      pg.sql(server.db, `INSERT INTO landings (session_id, by_id, branch, named, state, why, when_secs, asked_at, done_at) SELECT id, owner_id, 'mend/try-tax', true, 'refused', 'mend/try-tax is protected on github.com: push to another branch', 1767171600, now() - interval '2 hours', now() - interval '2 hours' FROM sessions WHERE id = '${sid}'`);
      const landing = pushed(pg, server, sid, "mend/fix-cart");
      openPull(pg, server, sid, landing, 42, { methods: "squash", head: "4f1c2d9e8b7a6f5e4d3c2b1a0f9e8d7c6b5a4f3e" });
      await signIn(page, server, ada);
      await page.goto(`${server.url}/s/${sid}`);
      await page.getByRole("tab", { name: /Change/ }).click();
      await expect(page.getByRole("link", { name: /#42 Take the discount off before tax/ })).toBeVisible();
    },
  },
  {
    name: "session-pull-form",
    says: "A pull request asked from a landing, refused until a Git login is connected",
    keepsChanges: true,
    reach: async ({ page, server, ada, pg }) => {
      const { sid } = await githubSession(server, ada);
      pushed(pg, server, sid, "mend/fix-cart");
      await signIn(page, server, ada);
      await page.goto(`${server.url}/s/${sid}`);
      await page.getByRole("tab", { name: /Change/ }).click();
      await page.getByRole("button", { name: /^Open a (pull or merge|pull|merge) request…$/ }).click();
      const form = page.getByRole("form", { name: "A pull or merge request from mend/fix-cart" });
      await form.getByLabel("Title").fill("Take the discount off before tax");
      await form.getByRole("button", { name: "Ask for it" }).click();
      await expect(form.getByRole("alert")).toContainText("Connect a Git login first.");
    },
  },
  {
    name: "session-pull-merge",
    says: "An open pull request its owner may merge, two ways allowed, its last merge refused by GitHub",
    keepsChanges: true,
    reach: async ({ page, server, ada, pg }) => {
      const { sid } = await githubSession(server, ada);
      const landing = pushed(pg, server, sid, "mend/fix-cart");
      openPull(pg, server, sid, landing, 42, { methods: "merge,squash", head: "4f1c2d9e8b7a6f5e4d3c2b1a0f9e8d7c6b5a4f3e", mergeWhy: 'GitHub won\'t merge it yet: Required status check "ci" is expected.' });
      await signIn(page, server, ada);
      await page.goto(`${server.url}/s/${sid}`);
      await page.getByRole("tab", { name: /Change/ }).click();
      await expect(page.getByText(/Not merged: GitHub won't merge it yet/)).toBeVisible();
    },
  },
  {
    name: "session-pull-merge-confirm",
    says: "The confirmation before a merge: the pull request, its base, the way and the head",
    keepsChanges: true,
    reach: async ({ page, server, ada, pg }) => {
      const { sid } = await githubSession(server, ada);
      const landing = pushed(pg, server, sid, "mend/fix-cart");
      openPull(pg, server, sid, landing, 42, { methods: "squash", head: "4f1c2d9e8b7a6f5e4d3c2b1a0f9e8d7c6b5a4f3e" });
      await signIn(page, server, ada);
      await page.goto(`${server.url}/s/${sid}`);
      await page.getByRole("tab", { name: /Change/ }).click();
      await page.getByRole("button", { name: "Merge #42…" }).click();
      await expect(page.getByRole("alertdialog", { name: "Merge #42 into main?" })).toBeVisible();
    },
  },
  {
    name: "session-saves",
    says: "A session's Saves tab while all is well: saved minutes ago, what each part holds, the idle stop",
    reach: async ({ page, server, ada }) => {
      const op = await signInAs(server, ada);
      const project = (await op.post<{ id: string }>("/projects", { name: "checkout", repositories: ["/srv/repos/checkout"] })).body.id;
      const sid = (await op.post<{ id: string }>("/sessions", { project_id: project, title: "Fix the cart total" })).body.id;
      // A session that has saved for a while, as the server answers for it; the rig runs no machine to save.
      await page.route(
        (url) => url.pathname === `/sessions/${sid}/saves`,
        (r) =>
          r.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              state: "live",
              label: "saving as it goes",
              last_secs: 130,
              chains: [
                { chain: "repo", n: 41, kind: "mark", secs: 130 },
                { chain: "home", n: 12, kind: "auto", secs: 610 },
                { chain: "bulk-linux-x86_64", n: 3, kind: "auto", secs: 3_900 },
              ],
              idle_at: "2027-01-01T18:00:00Z",
              store: { bytes: 734_003_200, only: 52_428_800, captures: 56, packs: 9, deleting: 0 },
            }),
          }),
      );
      await signIn(page, server, ada);
      await page.goto(`${server.url}/s/${sid}`);
      await page.getByRole("tab", { name: "Saves" }).click();
      await expect(page.getByText("Saved 2 minutes ago. It saves as it goes.")).toBeVisible();
      await page.getByText("What is saved").click();
    },
  },
  {
    name: "session-saves-not-saved",
    says: "A session's Saves tab when its work isn't saved, reached from the header's warning",
    reach: async ({ page, server, ada, pg }) => {
      const op = await signInAs(server, ada);
      const project = (await op.post<{ id: string }>("/projects", { name: "checkout", repositories: ["/srv/repos/checkout"] })).body.id;
      const sid = (await op.post<{ id: string }>("/sessions", { project_id: project, title: "Fix the cart total" })).body.id;
      pg.sql(server.db, `UPDATE sessions SET save_state = 'not_saved', save_why = 'the workspace''s disk is full' WHERE id = '${sid}'`);
      await signIn(page, server, ada);
      await page.goto(`${server.url}/s/${sid}`);
      await page.getByRole("button", { name: "Work not saved" }).click();
      await expect(page.getByText(/Its work isn't all saved/)).toBeVisible();
    },
  },
  {
    name: "session-saves-left",
    says: "Work left on another machine, named, its export as a branch asked and on its way",
    reach: async ({ page, server, ada, pg }) => {
      const op = await signInAs(server, ada);
      const project = (await op.post<{ id: string }>("/projects", { name: "checkout", repositories: ["/srv/repos/checkout"] })).body.id;
      const sid = (await op.post<{ id: string }>("/sessions", { project_id: project, title: "Fix the cart total" })).body.id;
      // A workspace's row holds its machine's id, as `report_stale` writes it; the page names the machine.
      const mini = machineNamed(pg, server.db, "mac-mini");
      pg.sql(server.db, `INSERT INTO stale_workspaces (session_id, node_id, workspace, epoch, unsaved, since) VALUES ('${sid}', '${mini}', 's-left-1', 1, 3, now() - interval '3 hours'), ('${sid}', '${mini}', 's-left-2', 2, 1, now() - interval '20 minutes')`);
      // A fixed branch, so the picture is the same on every run (the server names it from the session's id).
      pg.sql(server.db, `UPDATE stale_workspaces SET export_ask = 1, export_state = 'asked', export_branch = 'mend/export/1a2b3c4d-1', export_asked_at = now() WHERE session_id = '${sid}' AND workspace = 's-left-1'`);
      await signIn(page, server, ada);
      await page.goto(`${server.url}/s/${sid}`);
      await page.getByRole("tab", { name: "Saves" }).click();
      await expect(page.getByText(/it waits for/)).toBeVisible();
    },
  },
  {
    name: "session-saves-discard",
    says: "Discarding a kept workspace's unsaved work: the server's words, the word to type",
    reach: async ({ page, server, ada }) => {
      const op = await signInAs(server, ada);
      const project = (await op.post<{ id: string }>("/projects", { name: "checkout", repositories: ["/srv/repos/checkout"] })).body.id;
      const sid = (await op.post<{ id: string }>("/sessions", { project_id: project, title: "Fix the cart total" })).body.id;
      // A kept workspace and its preview, as the server answers, its machine by id and by name; the
      // rig runs no machine to keep one.
      await page.route(
        (url) => url.pathname === `/sessions/${sid}/saves`,
        (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ state: "live", label: "saving as it goes", last_secs: 60, workspaces: [{ node: "7a2c4e6f-1b3d-4f5a-8c9e-0d1f2a3b4c5d", machine: "mac-mini", workspace: "s-old-1", inc: 1, label: "kept", words: "kept: not confirmed saved", can: ["discard"] }] }) }),
      );
      await page.route(
        (url) => url.pathname === `/sessions/${sid}/discard`,
        (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ result: "preview", node: "7a2c4e6f-1b3d-4f5a-8c9e-0d1f2a3b4c5d", machine: "mac-mini", workspace: "s-old-1", label: "kept", lost: "What this workspace on mac-mini did after its last save, at 14:05 UTC, is nowhere else: discarding it loses that for good. Any commits, branches or stashes made in it since go with it, as nothing pushed them anywhere Mend keeps. The session's saves, and its branch, stay as they are.", code: "a1b2c3" }) }),
      );
      await signIn(page, server, ada);
      await page.goto(`${server.url}/s/${sid}`);
      await page.getByRole("tab", { name: "Saves" }).click();
      await page.getByRole("button", { name: "Discard…" }).click();
      await expect(page.getByRole("alertdialog")).toContainText("is nowhere else");
    },
  },
  {
    name: "session-saves-lost",
    says: "After a save lost part of what it needs: how to go on",
    reach: async ({ page, server, ada }) => {
      const op = await signInAs(server, ada);
      const project = (await op.post<{ id: string }>("/projects", { name: "checkout", repositories: ["/srv/repos/checkout"] })).body.id;
      const sid = (await op.post<{ id: string }>("/sessions", { project_id: project, title: "Fix the cart total" })).body.id;
      await page.route(
        (url) => url.pathname === `/sessions/${sid}/saves`,
        (r) =>
          r.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({ state: "live", label: "saving as it goes", last_secs: 300, recover: [{ chain: "repo", n: 9, lost: 1, earlier: [{ chain: "repo", n: 6, kind: "mark", secs: 720 }, { chain: "repo", n: 4, kind: "auto", secs: 2_400 }], can: ["earlier", "without"] }] }),
          }),
      );
      await signIn(page, server, ada);
      await page.goto(`${server.url}/s/${sid}`);
      await page.getByRole("tab", { name: "Saves" }).click();
      await expect(page.getByRole("heading", { name: "How to go on" })).toBeVisible();
    },
  },
  {
    name: "session-saves-lost-without",
    says: "Going on without the files a lost save can't bring back: the list, and that the agent won't know",
    reach: async ({ page, server, ada }) => {
      const op = await signInAs(server, ada);
      const project = (await op.post<{ id: string }>("/projects", { name: "checkout", repositories: ["/srv/repos/checkout"] })).body.id;
      const sid = (await op.post<{ id: string }>("/sessions", { project_id: project, title: "Fix the cart total" })).body.id;
      await page.route(
        (url) => url.pathname === `/sessions/${sid}/saves`,
        (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ state: "live", label: "saving as it goes", last_secs: 300, recover: [{ chain: "repo", n: 9, lost: 1, earlier: [], can: ["without"] }] }) }),
      );
      await page.route(
        (url) => url.pathname === `/sessions/${sid}/recover`,
        (r) =>
          r.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({ result: "preview", chain: "repo", choice: "without", from: 9, lost: "14 files of the code can't be brought back: what they held was in the part of the store that is lost. The code goes on from its save at 14:05 UTC without them, and what they last held is gone.", files: ["src/cart.ts", "src/tax.ts", "src/discount.ts", "docs/"], files_count: 14, code: "c0ffee" }),
          }),
      );
      await signIn(page, server, ada);
      await page.goto(`${server.url}/s/${sid}`);
      await page.getByRole("tab", { name: "Saves" }).click();
      await page.getByRole("button", { name: /without the files it can't bring back/ }).click();
      await expect(page.getByRole("alertdialog", { name: "Go on without 14 files?" })).toBeVisible();
    },
  },
  {
    name: "machines-empty",
    says: "Machines, before any: what a machine is for, the one command, what happens after",
    reach: async ({ page, server, ada }) => {
      await signIn(page, server, ada);
      await page.goto(`${server.url}/m`);
      await expect(page.getByRole("heading", { name: "No machines yet" })).toBeVisible();
    },
  },
  {
    name: "machines",
    says: "Machines, the ones that can't take work first, each with why; another member's machine named",
    reach: async ({ page, server, ada }) => {
      // Connected machines, as the server answers; the rig runs none.
      await page.route(
        (url) => url.pathname === "/machines",
        (r) =>
          r.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              server_version: "0.2.0",
              machines: [
                { id: "a", name: "studio", whose: "organization", owner: "", state: "connected", seen_secs: 4, slots: 4, sessions: 1, running: 1, free_memory_mib: 12_288, free_disk_mib: 81_920, reported_secs: 20, version: "0.2.0", platform: "linux/amd64", addr: "10.0.0.7" },
                { id: "b", name: "old-box", whose: "organization", owner: "", state: "connected", seen_secs: 2, slots: 2, sessions: 2, running: 2, version: "0.1.0", version_problem: "upgrade mend-node on it to 0.2.0", platform: "linux/amd64" },
                { id: "c", name: "mac-mini", whose: "person", owner: "Ada Lovelace", state: "drained, away", seen_secs: 5_400, slots: 4, sessions: 0, running: 0, version: "0.2.0", platform: "darwin/arm64" },
                { id: "e", name: "gpu-box", whose: "organization", owner: "", state: "connected", seen_secs: 3, slots: 2, sessions: 0, running: 0, version: "0.2.0", platform: "linux/amd64", image: "mend-base:3f2a", image_state: "failed", image_why: "docker build: no space left on device" },
                { id: "f", name: "new-box", whose: "organization", owner: "", state: "connected", seen_secs: 1, slots: 4, sessions: 0, running: 0, version: "0.2.0", platform: "linux/amd64", image: "mend-base:3f2a", image_state: "preparing" },
                { id: "d", name: "bea-laptop", whose: "person", owner: "Bea Example", state: "connected", seen_secs: 9, limited: true },
              ],
            }),
          }),
      );
      await signIn(page, server, ada);
      await page.goto(`${server.url}/m`);
      await expect(page.getByRole("heading", { name: "old-box" })).toBeVisible();
    },
  },
  {
    name: "machines-standbys",
    says: "Machines with hot standbys configured: ready and warming counts, hidden when 0, and the Standbys form open",
    reach: async ({ page, server, ada }) => {
      await page.route(
        (url) => url.pathname === "/machines",
        (r) =>
          r.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              server_version: "0.2.0",
              machines: [
                { id: "a", name: "studio", whose: "organization", owner: "", state: "connected", seen_secs: 4, slots: 4, sessions: 1, running: 1, standby_target: 2, standbys_ready: 1, standbys_warming: 1, free_memory_mib: 12_288, free_disk_mib: 81_920, reported_secs: 20, version: "0.2.0", platform: "linux/amd64" },
                { id: "b", name: "worker", whose: "organization", owner: "", state: "connected", seen_secs: 2, slots: 4, sessions: 0, running: 0, standby_target: 2, standbys_ready: 2, standbys_warming: 0, free_memory_mib: 16_384, free_disk_mib: 102_400, reported_secs: 10, version: "0.2.0", platform: "linux/amd64" },
                { id: "c", name: "spare", whose: "person", owner: "Ada Lovelace", state: "connected", seen_secs: 6, slots: 2, sessions: 0, running: 0, standby_target: 0, standbys_ready: 0, standbys_warming: 0, version: "0.2.0", platform: "linux/amd64" },
              ],
            }),
          }),
      );
      await signIn(page, server, ada);
      await page.goto(`${server.url}/m`);
      await expect(page.getByText("Standbys: 1 of 2 ready, 1 warming.")).toBeVisible();
      await page.getByRole("listitem").filter({ has: page.getByRole("heading", { name: "studio", exact: true }) }).getByRole("button", { name: "Standbys…" }).click();
      await expect(page.getByLabel("Standbys", { exact: true })).toBeVisible();
    },
  },
  {
    name: "session-waits-for-machine",
    says: "A session that waits for a machine, saying why on its page",
    reach: async ({ page, server, ada }) => {
      const op = await signInAs(server, ada);
      const project = (await op.post<{ id: string }>("/projects", { name: "checkout", repositories: ["/srv/repos/checkout"] })).body.id;
      const sid = (await op.post<{ id: string }>("/sessions", { project_id: project, title: "Fix the cart total" })).body.id;
      expect((await op.post(`/sessions/${sid}/prompts`, { text: "Go on" })).status).toBe(202);
      await signIn(page, server, ada);
      await page.goto(`${server.url}/s/${sid}`);
      await expect(page.getByRole("region", { name: "Where it could run" })).toBeVisible();
      },
    },
    {
    name: "settings-people",
    says: "People: an invitation just made, its link shown once, and the members with their logins",
    reach: async ({ page, server, ada }) => {
      const op = await signInAs(server, ada);
      const link = await invite(op);
      expect((await fetch(`${server.url}/invitations/accept`, { method: "POST", headers: { "Content-Type": "application/json", Origin: server.url }, body: JSON.stringify({ token: link.token, name: "Bea Example", login: "bea", password: madeUpPassword() }) })).status).toBe(201);
      await signIn(page, server, ada);
      await page.goto(`${server.url}/settings/people`);
      await page.getByRole("button", { name: "Invite someone" }).click();
      await page.getByLabel("Note (for you)").fill("For Grace");
      await page.getByRole("button", { name: "Make the link" }).click();
      await expect(page.getByRole("group", { name: "A link shown once" })).toBeVisible();
    },
  },
  {
    name: "settings-people-remove",
    says: "Removing someone: what happens to their sessions, projects, machines, logins and keys, and what comes back",
    reach: async ({ page, server, ada }) => {
      const op = await signInAs(server, ada);
      const link = await invite(op);
      expect((await fetch(`${server.url}/invitations/accept`, { method: "POST", headers: { "Content-Type": "application/json", Origin: server.url }, body: JSON.stringify({ token: link.token, name: "Bea Example", login: "bea", password: madeUpPassword() }) })).status).toBe(201);
      await signIn(page, server, ada);
      await page.goto(`${server.url}/settings/people`);
      await page.getByRole("button", { name: "Remove Bea Example (bea)…" }).click();
      await expect(page.getByRole("alertdialog")).toBeVisible();
    },
  },
  {
    name: "settings-keys",
    says: "Access keys: one just made and shown once, one live, one revoked",
    reach: async ({ page, server, ada }) => {
      const op = await signInAs(server, ada);
      expect((await op.post("/keys", { name: "Build server", days: 0 })).status).toBe(201);
      const old = await op.post<{ id: string }>("/keys", { name: "Old laptop", days: 90 });
      expect((await op.post(`/keys/${old.body.id}/revoke`, {})).status).toBe(200);
      await signIn(page, server, ada);
      await page.goto(`${server.url}/settings/keys`);
      await page.getByRole("button", { name: "Make a key" }).click();
      await page.getByLabel("Name").fill("Laptop");
      await page.getByRole("button", { name: "Make the key" }).click();
      await expect(page.getByRole("group", { name: "A key shown once" })).toBeVisible();
    },
  },
  {
    name: "settings-activity",
    says: "The organization's activity: invitations, joining, a role, sharing, a network policy and a key, newest first",
    reach: async ({ page, server, ada }) => {
      const op = await signInAs(server, ada);
      const link = await invite(op);
      expect((await fetch(`${server.url}/invitations/accept`, { method: "POST", headers: { "Content-Type": "application/json", Origin: server.url }, body: JSON.stringify({ token: link.token, name: "Bea Example", login: "bea", password: madeUpPassword() }) })).status).toBe(201);
      const project = (await op.post<{ id: string }>("/projects", { name: "checkout", repositories: ["/srv/repos/checkout"] })).body.id;
      expect((await op.post(`/projects/${project}/share`, { shared: true })).status).toBe(200);
      expect((await op.post(`/projects/${project}/network`, { mode: "restricted", hosts: [{ host: "pypi.org" }, { host: "files.example" }], revision: 0 })).status).toBe(200);
      expect((await op.post("/keys", { name: "Laptop", days: 30 })).status).toBe(201);
      await signIn(page, server, ada);
      await page.goto(`${server.url}/settings/activity`);
      await expect(page.getByRole("list", { name: "Activity" })).toContainText("made the access key");
    },
  },
  {
    name: "settings-server",
    says: "The operator's organizations and accounts: one just made with its first owner's link, a limit, a disabled account",
    reach: async ({ page, server, ada }) => {
      const op = await signInAs(server, ada);
      const made = await op.post<{ id: string }>("/operator/organizations", { name: "Acme", days: 7 });
      expect(made.status).toBe(201);
      expect((await op.post(`/operator/organizations/${made.body.id}/limit`, { max_open_sessions: 10 })).status).toBe(200);
      const link = await invite(op);
      expect((await fetch(`${server.url}/invitations/accept`, { method: "POST", headers: { "Content-Type": "application/json", Origin: server.url }, body: JSON.stringify({ token: link.token, name: "Bea Example", login: "bea", password: madeUpPassword() }) })).status).toBe(201);
      const people = await op.get<{ people: ReadonlyArray<{ id: string; login?: string }> }>("/operator/people");
      const bea = people.body.people.find((p) => p.login === "bea")?.id ?? "";
      expect((await op.post(`/operator/people/${bea}/disable`, {})).status).toBe(200);
      await signIn(page, server, ada);
      await page.goto(`${server.url}/settings/server`);
      await page.getByRole("button", { name: "Make an organization" }).click();
      await page.getByLabel("Name").fill("Globex");
      await page.getByRole("button", { name: "Make it, with its first owner's invitation" }).click();
      await expect(page.getByRole("group", { name: "A link shown once" })).toBeVisible();
    },
  },
  {
    name: "settings-server-accounts",
    says: "The operator's accounts, a long list: long names and logins, several organizations, the operator, disabled ones",
    reach: async ({ page, server, ada }) => {
      // A server of many accounts, as the server answers; the rig makes a few.
      const first = ["Ada", "Bea", "Cy", "Dana", "Emeka", "Farah", "Gwen", "Hiro", "Ines", "Jonas", "Kalani", "Lucía", "Mateo", "Nadia", "Oluwaseun", "Priya", "Quentin", "Rosa", "Søren", "Tanvi", "Umar", "Valentina", "Wei", "Ximena", "Yusuf", "Zofia", "Anneliese-Marguerite", "Bartholomew"];
      const last = ["Lovelace", "Example", "Okafor", "Nakamura", "Fernández-Castillo", "Ólafsdóttir", "Van der Berg", "Kowalczyk-Wiśniewska", "Haddad", "Brennan"];
      const me = await personId(await signInAs(server, ada), "ada");
      const people = first.map((f, i) => ({
        id: i === 0 ? me : `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
        name: i === 0 ? "Ada Lovelace" : `${f} ${last[i % last.length]}`,
        login: i === 0 ? "ada" : `${f.toLowerCase().normalize("NFD").replace(/ø/g, "o").replace(/[^a-z-]/g, "")}${i % 3 === 0 ? ".contractor-2027" : ""}`,
        organizations: i % 5 === 0 ? 3 : i % 7 === 0 ? 0 : 1,
        operator: i === 0,
        disabled: i % 9 === 4,
      }));
      await page.route(
        (url) => url.pathname === "/operator/people",
        (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ people }) }),
      );
      await signIn(page, server, ada);
      await page.goto(`${server.url}/settings/server`);
      await expect(page.getByRole("region", { name: "Accounts" })).toContainText("Bartholomew");
    },
  },
  {
    name: "settings-reports-none",
    says: "Error reports, on a server with no Sentry to send them to: off, and how to name one",
    reach: async ({ page, server, ada }) => {
      await signIn(page, server, ada);
      await page.goto(`${server.url}/settings/server`);
      await expect(page.getByRole("region", { name: "Error reports" })).toContainText("This server has no Sentry to send them to.");
      await page.getByRole("region", { name: "Error reports" }).scrollIntoViewIfNeeded();
    },
  },
  {
    name: "settings-reports-off",
    says: "Error reports, off before any yes, with the operator's own Sentry found",
    reach: async ({ page, server, ada }) => {
      await reportsAre(page, { to: "off", found: "own", host: "sentry.acme.dev", why_off: "never_on", revision: 0, withheld: 3 });
      await signIn(page, server, ada);
      await page.goto(`${server.url}/settings/server`);
      await expect(page.getByRole("button", { name: "Turn on…" })).toBeVisible();
      await page.getByRole("region", { name: "Error reports" }).scrollIntoViewIfNeeded();
    },
  },
  {
    name: "settings-reports-dialog",
    says: "Turning error reports on to Mend's makers: what a report holds, asked first",
    reach: async ({ page, server, ada }) => {
      await reportsAre(page, { to: "off", found: "makers", why_off: "switched_off", revision: 2, changed_by: "Ada Lovelace (ada)", changed_secs: 7_200 });
      await signIn(page, server, ada);
      await page.goto(`${server.url}/settings/server`);
      await page.getByRole("button", { name: "Turn on…" }).click();
      await expect(page.getByRole("alertdialog", { name: "Send error reports to the people who make Mend?" })).toBeVisible();
    },
  },
  {
    name: "settings-reports-on",
    says: "Error reports on, to the operator's own Sentry: who turned them on, the counts, the last failure, and the machines that send nothing",
    reach: async ({ page, server, ada }) => {
      await reportsAre(page, { to: "own", agreed: "own", found: "own", host: "sentry.acme.dev", revision: 3, changed_by: "Ada Lovelace (ada)", changed_secs: 5_400, sent: 12, failed: 2, withheld: 5, last_failure: "sentry:status_503", nodes_without: ["attic", "tower"] });
      await signIn(page, server, ada);
      await page.goto(`${server.url}/settings/server`);
      await expect(page.getByRole("button", { name: "Turn off" })).toBeVisible();
      await page.getByRole("region", { name: "Error reports" }).scrollIntoViewIfNeeded();
    },
  },
  {
    name: "settings-reports-changed",
    says: "Error reports off because the server would now send them elsewhere than the yes was for",
    reach: async ({ page, server, ada }) => {
      await reportsAre(page, { to: "off", agreed: "own", found: "makers", why_off: "changed_destination", revision: 3, changed_by: "Ada Lovelace (ada)", changed_secs: 86_400 * 3 });
      await signIn(page, server, ada);
      await page.goto(`${server.url}/settings/server`);
      await expect(page.getByRole("region", { name: "Error reports" })).toContainText("would now send them to");
      await page.getByRole("region", { name: "Error reports" }).scrollIntoViewIfNeeded();
    },
  },
  {
    name: "machines-reports-on",
    says: "Machines while error reports are on: how a machine's owner keeps it from sending any",
    reach: async ({ page, server, ada }) => {
      await page.route("**/server/error-reporting", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ to: "makers" }) }));
      // One machine of Ada's, as the server answers: the line comes after the list.
      await page.route(
        (url) => url.pathname === "/machines",
        (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ server_version: "0.2.0", machines: [{ id: "a", name: "ada-laptop", whose: "person", owner: "Ada Lovelace", state: "connected", seen_secs: 4, slots: 4, sessions: 1, running: 1, version: "0.2.0", platform: "linux/amd64" }] }) }),
      );
      await signIn(page, server, ada);
      await page.goto(`${server.url}/m`);
      await expect(page.getByLabel("Error reports")).toContainText("mend node install -- --no-error-reports");
      await page.getByLabel("Error reports").scrollIntoViewIfNeeded();
    },
  },
  {
    name: "projects-empty",
    says: "Projects, before any",
    reach: async ({ page, server, ada }) => {
      await signIn(page, server, ada);
      await page.goto(`${server.url}/p`);
      await expect(page.getByRole("heading", { name: "No projects yet" })).toBeVisible();
    },
  },
  {
    name: "projects-list",
    says: "Projects: the table",
    reach: async ({ page, server, ada }) => {
      const { op } = await aProject({ server, ada });
      expect((await op.post("/projects", { name: "billing", repositories: ["https://git.example.com/acme/billing.git"], shared: true })).status).toBe(201);
      await signIn(page, server, ada);
      await page.goto(`${server.url}/p`);
      await expect(page.getByRole("row", { name: /billing/ })).toBeVisible();
    },
  },
  {
    name: "project-add",
    says: "Add project, sent with nothing in it",
    reach: async ({ page, server, ada }) => {
      await signIn(page, server, ada);
      await page.goto(`${server.url}/p`);
      await page.getByRole("button", { name: "Add project…" }).click();
      await page.getByRole("button", { name: "Add project", exact: true }).click();
      await expect(page.getByText("Give the project a name.")).toBeVisible();
    },
  },
  {
    name: "project-add-several",
    says: "Add project with several repositories filled in",
    reach: async ({ page, server, ada }) => {
      await signIn(page, server, ada);
      await page.goto(`${server.url}/p`);
      await page.getByRole("button", { name: "Add project…" }).click();
      const dialog = page.getByRole("dialog", { name: "Add project" });
      await dialog.getByLabel("Name").fill("storefront");
      await dialog.getByLabel("Repository").fill("https://github.com/acme/api.git");
      await dialog.getByRole("button", { name: "Add another repository" }).click();
      await dialog.getByLabel("Repository 2", { exact: true }).fill("https://github.com/acme/web.git");
      await dialog.getByRole("button", { name: "Add another repository" }).click();
      await dialog.getByLabel("Repository 3", { exact: true }).fill("https://github.com/acme/docs.git");
    },
  },
  {
    name: "project-page",
    says: "A project's page, for an owner",
    reach: async ({ page, server, ada }) => {
      const { id } = await aProject({ server, ada });
      await signIn(page, server, ada);
      await page.goto(`${server.url}/p/${id}`);
      await expect(page.getByRole("switch", { name: "Shared with everyone in the organization" })).toBeVisible();
    },
  },
  {
    name: "project-network",
    says: "A project's network policy, Restricted to two hosts, with a running workspace not on it yet",
    reach: async ({ page, server, ada }) => {
      const { op, id } = await aProject({ server, ada });
      expect((await op.post(`/projects/${id}/network`, { mode: "restricted", hosts: [{ host: "pypi.org" }, { host: "files.example", ports: [443, 8443], paths: ["/dist/"] }], revision: 0 })).status).toBe(200);
      const sid = (await op.post<{ id: string }>("/sessions", { project_id: id, title: "Fix the cart total" })).body.id;
      // How far it reached, as a server with machines answers; the rig runs none.
      await page.route(
        (url) => url.pathname === `/projects/${id}/network`,
        async (route) => {
          const real = await route.fetch();
          const body = (await real.json()) as Record<string, unknown>;
          await route.fulfill({ response: real, json: { ...body, workspaces: 3, current: 2, asleep: 1, behind: [{ session: sid, machine: "mac-mini", why: "on mac-mini, which is not connected: it keeps the policy it had until it is" }] } });
        },
      );
      await signIn(page, server, ada);
      await page.goto(`${server.url}/p/${id}`);
      await expect(page.getByRole("list", { name: "Not on it yet" })).toContainText("Fix the cart total");
    },
  },
  {
    name: "project-network-change",
    says: "An owner changing a project's network policy: Restricted, a host listed and another being added",
    reach: async ({ page, server, ada }) => {
      const { id } = await aProject({ server, ada });
      await signIn(page, server, ada);
      await page.goto(`${server.url}/p/${id}`);
      await page.getByRole("region", { name: "Network" }).getByRole("button", { name: "Change…" }).click();
      const form = page.getByRole("form", { name: "Change the network policy" });
      await form.getByRole("radio", { name: /^Restricted:/ }).click();
      await form.getByLabel("Host", { exact: true }).fill("pypi.org");
      await form.getByRole("button", { name: "Add a host" }).click();
      await expect(form.getByRole("group", { name: "Host 2" })).toBeVisible();
    },
  },
  {
    name: "env-empty",
    says: "A project's variables and secrets, before any, on a server that keeps no secrets: it says so in place of adding one",
    reach: async ({ page, server, ada }) => {
      const { id } = await aProject({ server, ada });
      await signIn(page, server, ada);
      await page.goto(`${server.url}/p/${id}`);
      const env = page.getByRole("region", { name: "Variables and secrets" });
      await expect(env).toContainText("This server keeps no secrets: only variables can be set.");
      await expect(env.getByRole("button", { name: "Add a secret" })).toHaveCount(0);
      await env.scrollIntoViewIfNeeded();
    },
  },
  {
    name: "env-list",
    says: "A shared project's variables, with their values, and its secrets, never theirs: how each is delivered, who set it, and who they reach",
    reach: async ({ page, server, ada }) => {
      const { op, id } = await aProject({ server, ada });
      expect((await op.post(`/projects/${id}/share`, { shared: true })).status).toBe(200);
      const me = await personId(op, "ada");
      await envAnswer(page, id, {
        variables: [
          { name: "DATABASE_URL", value: "postgres://app@db.internal:5432/checkout", set_by: me, set_at: AT },
          { name: "NODE_ENV", value: "development", set_by: me, set_at: AT },
          { name: "PUBLIC_URL", value: "https://checkout.example.com/${BRANCH}", set_by: me, set_at: AT },
        ],
        secrets: [
          { name: "GITHUB_TOKEN", delivery: "direct", set_by: me, set_at: AT },
          { name: "STRIPE_SECRET_KEY", delivery: "direct", set_by: "00000000-0000-4000-8000-0000000000c3", set_at: AT },
        ],
        reach: REACH,
      });
      await signIn(page, server, ada);
      await page.goto(`${server.url}/p/${id}`);
      await expect(page.getByRole("list", { name: "Secrets" })).toContainText("STRIPE_SECRET_KEY");
      await page.getByRole("region", { name: "Variables and secrets" }).scrollIntoViewIfNeeded();
    },
  },
  {
    name: "env-read-only",
    says: "A member who may read a project's variables but not change them: no control offered, and who does change them",
    reach: async ({ page, server, ada }) => {
      const { id } = await aProject({ server, ada });
      await envAnswer(page, id, { may_change: false, variables: [{ name: "NODE_ENV", value: "development" }], secrets: [{ name: "GITHUB_TOKEN", delivery: "direct" }] });
      await signIn(page, server, ada);
      await page.goto(`${server.url}/p/${id}`);
      const env = page.getByRole("region", { name: "Variables and secrets" });
      await expect(env).toContainText("Only the project's creator, or an owner of the organization, changes them.");
      await expect(env.getByRole("button")).toHaveCount(0);
      await env.scrollIntoViewIfNeeded();
    },
  },
  {
    name: "env-long",
    says: "A variable with a very long value: three lines of it, and a button that shows it whole",
    reach: async ({ page, server, ada }) => {
      const { id } = await aProject({ server, ada });
      const long = `{"regions":[${Array.from({ length: 60 }, (_, i) => `{"name":"region-${i}","endpoint":"https://r${i}.example.com/v1","weight":${i % 7}}`).join(",")}]}`;
      await envAnswer(page, id, { variables: [{ name: "FEATURE_FLAGS", value: long }, { name: "NODE_ENV", value: "development" }] });
      await signIn(page, server, ada);
      await page.goto(`${server.url}/p/${id}`);
      const list = page.getByRole("list", { name: "Variables" });
      await expect(list.getByRole("button", { name: `Show all ${long.length.toLocaleString("en")} characters` })).toBeVisible();
      await list.scrollIntoViewIfNeeded();
    },
  },
  {
    name: "env-forty",
    says: "A project with forty variables and secrets: a field finds one by name, and each list says how many it holds",
    reach: async ({ page, server, ada }) => {
      const { op, id } = await aProject({ server, ada });
      const me = await personId(op, "ada");
      const names = ["API", "AUTH", "BILLING", "CACHE", "CDN", "DB", "EMAIL", "EVENTS", "FEATURE", "GEO", "IMAGES", "JOBS", "LOGS", "MAPS", "METRICS", "PAYMENTS", "QUEUE", "SEARCH", "SMS", "STORAGE"];
      await envAnswer(page, id, {
        variables: names.flatMap((n, i) => (i < 15 ? [{ name: `${n}_URL`, value: `https://${n.toLowerCase()}.internal.example.com`, set_by: me, set_at: AT }, { name: `${n}_TIMEOUT_MS`, value: String(1000 + i * 250), set_by: me, set_at: AT }] : [])),
        secrets: names.slice(10).map((n) => ({ name: `${n}_TOKEN`, delivery: "direct", set_by: me, set_at: AT })),
      });
      await signIn(page, server, ada);
      await page.goto(`${server.url}/p/${id}`);
      await expect(page.getByRole("searchbox", { name: "Find a variable or secret" })).toBeVisible();
      await expect(page.getByRole("list", { name: "Variables" }).getByRole("listitem")).toHaveCount(30);
      await expect(page.getByRole("list", { name: "Secrets" }).getByRole("listitem")).toHaveCount(10);
      await page.getByRole("region", { name: "Variables and secrets" }).scrollIntoViewIfNeeded();
    },
  },
  {
    name: "env-add-variable",
    says: "Adding a variable whose value is a URL with a password in it: it says so, and offers to make it a secret",
    reach: async ({ page, server, ada }) => {
      const { id } = await aProject({ server, ada });
      await envAnswer(page, id, {});
      await signIn(page, server, ada);
      await page.goto(`${server.url}/p/${id}`);
      await page.getByRole("button", { name: "Add a variable" }).click();
      const form = page.getByRole("form", { name: "Add a variable" });
      await form.getByLabel("Name", { exact: true }).fill("DATABASE_URL");
      await form.getByLabel("Value", { exact: true }).fill("postgres://app:madeup@db.internal:5432/checkout");
      await expect(form.getByRole("button", { name: "Make it a secret instead" })).toBeVisible();
    },
  },
  {
    name: "env-name-refused",
    says: "A variable's name refused as it is saved, in red: one the agent reads, with a way that works",
    reach: async ({ page, server, ada }) => {
      const { id } = await aProject({ server, ada });
      await signIn(page, server, ada);
      await page.goto(`${server.url}/p/${id}`);
      await page.getByRole("button", { name: "Add a variable" }).click();
      const form = page.getByRole("form", { name: "Add a variable" });
      await form.getByLabel("Name", { exact: true }).fill("OPENAI_API_KEY");
      await form.getByLabel("Value", { exact: true }).fill("https://api.example.com/${REGION}");
      await form.getByRole("button", { name: "Save the variable" }).click();
      await expect(form).toContainText("is read by the agent itself");
    },
  },
  {
    name: "env-add-secret",
    says: "Adding a secret to a shared project: its value hidden as typed with a button to show it, how it's delivered, and who it reaches, said once",
    reach: async ({ page, server, ada }) => {
      const { op, id } = await aProject({ server, ada });
      expect((await op.post(`/projects/${id}/share`, { shared: true })).status).toBe(200);
      await envAnswer(page, id, { secrets: [{ name: "GITHUB_TOKEN", delivery: "direct" }], reach: REACH });
      await signIn(page, server, ada);
      await page.goto(`${server.url}/p/${id}`);
      await page.getByRole("button", { name: "Add a secret" }).click();
      const form = page.getByRole("form", { name: "Add a secret" });
      await form.getByLabel("Name", { exact: true }).fill("STRIPE_SECRET_KEY");
      await form.getByLabel("Value", { exact: true }).fill("sk_test_madeup\nsecond line");
      await expect(form.getByRole("button", { name: "Show" })).toHaveAttribute("aria-pressed", "false");
      await expect(page.getByText(REACH)).toHaveCount(1);
    },
  },
  {
    name: "env-stale",
    says: "A change the server refuses, in its words: someone changed them first, and nothing was saved",
    reach: async ({ page, server, ada }) => {
      const { id } = await aProject({ server, ada });
      await page.route(
        (url) => url.pathname === `/projects/${id}/env`,
        (r) => (r.request().method() === "POST" ? r.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: "stale", message: "the project's variables and secrets changed since they were read: they are at revision 4 now; read them again, and decide again. Nothing was changed" }) }) : r.fallback()),
      );
      await signIn(page, server, ada);
      await page.goto(`${server.url}/p/${id}`);
      await page.getByRole("button", { name: "Add a variable" }).click();
      const form = page.getByRole("form", { name: "Add a variable" });
      await form.getByLabel("Name", { exact: true }).fill("PORT");
      await form.getByLabel("Value", { exact: true }).fill("8080");
      await form.getByRole("button", { name: "Save the variable" }).click();
      await expect(form.getByRole("alert")).toContainText("Someone changed them while you were.");
    },
  },
  {
    name: "env-import",
    says: "Importing a .env file: where each entry goes and why, a name refused with the name it could be saved as, a line it can't read, and nothing saved until each has an answer",
    reach: async ({ page, server, ada }) => {
      const { id } = await aProject({ server, ada });
      await envAnswer(page, id, {});
      await signIn(page, server, ada);
      await page.goto(`${server.url}/p/${id}`);
      await page.locator('input[type="file"]').setInputFiles({ name: ".env", mimeType: "text/plain", buffer: Buffer.from(IMPORT) });
      const plan = page.getByRole("region", { name: "What .env gives" });
      await expect(plan).toContainText("2 entries or lines need an answer");
      await expect(plan.getByRole("button", { name: "Save 5 entries" })).toBeDisabled();
    },
  },
  {
    name: "env-import-answered",
    says: "The same import answered: the refused name saved as the one it suggests, the line left out, and the count of what will be saved",
    reach: async ({ page, server, ada }) => {
      const { id } = await aProject({ server, ada });
      await envAnswer(page, id, {});
      await signIn(page, server, ada);
      await page.goto(`${server.url}/p/${id}`);
      await page.locator('input[type="file"]').setInputFiles({ name: ".env", mimeType: "text/plain", buffer: Buffer.from(IMPORT) });
      const plan = page.getByRole("region", { name: "What .env gives" });
      await plan.getByRole("group", { name: "What to do with OPENAI_API_KEY" }).getByRole("button", { name: "Save it as MYAPP_OPENAI_API_KEY" }).click();
      await plan.getByRole("group", { name: "What to do with line 10" }).getByRole("button", { name: "Leave it out" }).click();
      await expect(plan.getByRole("button", { name: "Save 6 entries" })).toBeEnabled();
    },
  },
  {
    name: "env-import-stopped",
    says: "An import with a quote that never closes: nothing after it was read, so the file can't be saved as it stands",
    reach: async ({ page, server, ada }) => {
      const { id } = await aProject({ server, ada });
      await envAnswer(page, id, {});
      await signIn(page, server, ada);
      await page.goto(`${server.url}/p/${id}`);
      await page.locator('input[type="file"]').setInputFiles({ name: ".env", mimeType: "text/plain", buffer: Buffer.from('PORT=8080\nSIGNING_KEY="-----BEGIN PRIVATE KEY-----\nMIIBmadeup\nNODE_ENV=production\n') });
      const plan = page.getByRole("region", { name: "What .env gives" });
      await expect(plan).toContainText("Line 2 opens a quote that never closes");
      await expect(plan.getByRole("button", { name: "Save 1 entry" })).toBeDisabled();
    },
  },
  {
    name: "project-rename",
    says: "A project renamed from its page: the name in place, what a new one changes, and Save",
    reach: async ({ page, server, ada }) => {
      const { id } = await aProject({ server, ada });
      await signIn(page, server, ada);
      await page.goto(`${server.url}/p/${id}`);
      await page.getByRole("button", { name: "Rename…" }).click();
      await page.getByRole("form", { name: "Rename the project" }).getByLabel("Name", { exact: true }).fill("storefront");
    },
  },
  {
    name: "project-address-refused",
    says: "A new address the server can't read with the person's Git login: its words, and the way to connect one",
    reach: async ({ page, server, ada }) => {
      const { id } = await aProject({ server, ada });
      await page.route(
        (url) => url.pathname === `/projects/${id}/address`,
        (r) => r.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: "not_readable", message: "https://git.acme.test/acme/checkout.git cannot be read with your Git login for its host, or with none if you have none: connect one that reads it, or check the address. Nothing was changed" }) }),
      );
      await signIn(page, server, ada);
      await page.goto(`${server.url}/p/${id}`);
      await page.getByRole("button", { name: /^Change address of/ }).click();
      const form = page.getByRole("form", { name: /^A new address for/ });
      await form.getByLabel("New address").fill("https://git.acme.test/acme/checkout.git");
      await form.getByRole("button", { name: "Change the address" }).click();
      await expect(form.getByRole("link", { name: "Connect a Git login in Settings" })).toBeVisible();
    },
  },
  {
    name: "project-address-changed",
    says: "A repository at its new address: said, and the network rules that open it, each with its command",
    reach: async ({ page, server, ada }) => {
      const { id } = await aProject({ server, ada });
      await page.route(
        (url) => url.pathname === `/projects/${id}/address`,
        (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ result: "changed", rules: [{ host: "github.com", paths: ["/acme/checkout.git"] }], commands: ["mend project network id:0b1e2f3a remove github.com"] }) }),
      );
      await signIn(page, server, ada);
      await page.goto(`${server.url}/p/${id}`);
      await page.getByRole("button", { name: /^Change address of/ }).click();
      const form = page.getByRole("form", { name: /^A new address for/ });
      await form.getByLabel("New address").fill("https://github.com/acme/storefront.git");
      await form.getByRole("button", { name: "Change the address" }).click();
      await expect(page.getByRole("list", { name: "Rules that open the repository" })).toBeVisible();
    },
  },
  {
    name: "project-delete",
    says: "Deleting a project: what goes, those sessions with changes never pushed first, another member's sessions, what isn't touched, and its name to type",
    reach: async ({ page, server, ada }) => {
      const { id } = await aProject({ server, ada });
      await deletionAnswer(page, id, {
        sessions: 3,
        each: [
          { session: "s1", label: "“Tidy the README” (0b1e2f3a)", lost: "its conversation and its 2 turns, with their checkpoints and diffs; its 4 saves, 1.2 MiB in the store", unlanded: false },
          { session: "s2", label: "“Fix the cart total” (1c2d3e4f)", lost: "its conversation and its 9 turns, with their checkpoints and diffs; its 31 saves, 18 MiB in the store", unlanded: true },
          { session: "s3", label: "“Upgrade React” (2d3e4f5a)", lost: "its conversation and its 5 turns, with their checkpoints and diffs; its 12 saves, 6 MiB in the store", unlanded: false },
        ],
        others: [{ person: "00000000-0000-4000-8000-0000000000b2", name: "Bea Example", sessions: 1 }],
      });
      await signIn(page, server, ada);
      await page.goto(`${server.url}/p/${id}`);
      await page.getByRole("button", { name: "Delete project…" }).click();
      const dialog = page.getByRole("alertdialog");
      await expect(dialog).toContainText("Has changes never pushed");
      await dialog.getByLabel("Type checkout to delete it").fill("checkout");
    },
  },
  {
    name: "project-delete-busy",
    says: "A project that can't be deleted now, a turn running: why, and Check again",
    reach: async ({ page, server, ada }) => {
      const { id } = await aProject({ server, ada });
      await deletionAnswer(page, id, { busy: "“Fix the cart total” (1c2d3e4f): a turn of it is running: stop it first (mend stop)" });
      await signIn(page, server, ada);
      await page.goto(`${server.url}/p/${id}`);
      await page.getByRole("button", { name: "Delete project…" }).click();
      await expect(page.getByRole("alertdialog").getByRole("button", { name: "Check again" })).toBeVisible();
    },
  },
  {
    name: "project-delete-unsaved",
    says: "A project whose workspace holds work not saved: said, and a switch, off, that must be on to delete it",
    reach: async ({ page, server, ada }) => {
      const { id } = await aProject({ server, ada });
      await deletionAnswer(page, id, { unsaved: ["“Fix the cart total” (1c2d3e4f)'s workspace mend-1c2d3e4f on laptop: What the session did after its last save, at 14:02, is nowhere else: discarding it loses that for good. It saved twice more on laptop, but those saves never reached Mend's store, and they go too."] });
      await signIn(page, server, ada);
      await page.goto(`${server.url}/p/${id}`);
      await page.getByRole("button", { name: "Delete project…" }).click();
      const dialog = page.getByRole("alertdialog");
      await expect(dialog.getByRole("switch", { name: "Delete that work too" })).not.toBeChecked();
      await dialog.getByLabel("Type checkout to delete it").fill("checkout");
    },
  },
  {
    name: "project-delete-forty",
    says: "Deleting a project of forty sessions: eight listed, those never pushed first, the rest counted with how many of them were never pushed, the field and the button in reach",
    reach: async ({ page, server, ada }) => {
      const { id } = await aProject({ server, ada });
      const each = Array.from({ length: 40 }, (_, i) => ({ session: `s${i}`, label: `“Session ${i + 1}” (${String(i).padStart(8, "0")})`, lost: i === 0 ? "its conversation and its 1 turn, with its checkpoint and diff" : `its conversation and its ${i + 1} turns, with their checkpoints and diffs`, unlanded: i >= 30 }));
      await deletionAnswer(page, id, { sessions: 40, each });
      await signIn(page, server, ada);
      await page.goto(`${server.url}/p/${id}`);
      await page.getByRole("button", { name: "Delete project…" }).click();
      await expect(page.getByRole("alertdialog")).toContainText("And 32 more, 2 with changes never pushed.");
    },
  },
  {
    name: "project-delete-one",
    says: "Deleting a project with one session: said in the singular, the session never pushed said so",
    reach: async ({ page, server, ada }) => {
      const { id } = await aProject({ server, ada });
      await deletionAnswer(page, id, { others: [{ person: "00000000-0000-4000-8000-0000000000b2", name: "Bea Example", sessions: 1 }] });
      await signIn(page, server, ada);
      await page.goto(`${server.url}/p/${id}`);
      await page.getByRole("button", { name: "Delete project…" }).click();
      await expect(page.getByRole("alertdialog")).toContainText("its 1 session: its conversation, changes and saves, for everyone in it.");
    },
  },
  {
    name: "projects-deleted",
    says: "Where a person lands after deleting a project: Projects, told what was deleted",
    reach: async ({ page, server, ada }) => {
      const { id } = await aProject({ server, ada });
      await signIn(page, server, ada);
      await page.goto(`${server.url}/p/${id}`);
      await page.getByRole("button", { name: "Delete project…" }).click();
      const dialog = page.getByRole("alertdialog");
      await dialog.getByLabel("Type checkout to delete it").fill("checkout");
      await dialog.getByRole("button", { name: "Delete checkout" }).click();
      await expect(page.getByRole("status").filter({ hasText: "Deleted checkout." })).toBeFocused();
    },
  },
  {
    name: "env-standin-add",
    says: "A secret kept from the agent, being added: what the agent gets chosen in words, the hosts with their warning, the header with how the app sends the stand-in, and where the value will go",
    reach: async ({ page, server, ada }) => {
      const { id } = await aProject({ server, ada });
      await envAnswer(page, id, {});
      await signIn(page, server, ada);
      await page.goto(`${server.url}/p/${id}`);
      await page.getByRole("button", { name: "Add a secret" }).click();
      const form = page.getByRole("form", { name: "Add a secret" });
      await form.getByLabel("Name", { exact: true }).fill("STRIPE_API_KEY");
      await form.getByLabel("Value", { exact: true }).fill("sk_test_madeup_0123456789");
      await form.getByRole("radio", { name: /^A stand-in, never the value/ }).check();
      await form.getByLabel("Hosts", { exact: true }).fill("api.stripe.com");
      await expect(form).toContainText("Authorization: Bearer $STRIPE_API_KEY");
    },
  },
  {
    name: "env-standin-saved",
    says: "A secret kept from the agent, just saved: what happens next, and the stand-in itself with a button to copy it",
    reach: async ({ page, server, ada }) => {
      const { id } = await aProject({ server, ada });
      const saved = { secrets: [{ name: "STRIPE_API_KEY", delivery: "brokered", placeholder: "mend_sec_k3v9q2m7x4t8w1z6r5p0n2b8", header: "authorization", hosts: ["api.stripe.com"], ports: [443] }] };
      await envAnswer(page, id, {});
      await page.route(
        (url) => url.pathname === `/projects/${id}/env`,
        (r) => (r.request().method() === "POST" ? r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ project: id, revision: 8, variables: [], may_change: true, keeps_secrets: true, ...saved }) }) : r.fallback()),
      );
      await signIn(page, server, ada);
      await page.goto(`${server.url}/p/${id}`);
      await page.getByRole("button", { name: "Add a secret" }).click();
      const form = page.getByRole("form", { name: "Add a secret" });
      await form.getByLabel("Name", { exact: true }).fill("STRIPE_API_KEY");
      await form.getByLabel("Value", { exact: true }).fill("sk_test_madeup_0123456789");
      await form.getByRole("radio", { name: /^A stand-in, never the value/ }).check();
      await form.getByLabel("Hosts", { exact: true }).fill("api.stripe.com");
      await form.getByRole("button", { name: "Save the secret" }).click();
      await expect(page.getByRole("button", { name: "Copy the stand-in" })).toBeVisible();
    },
  },
  {
    name: "env-standin-narrow",
    says: "Where a secret kept from the agent goes, narrowed: a host taken away, no value asked, the value kept",
    reach: async ({ page, server, ada }) => {
      const { id } = await aProject({ server, ada });
      await envAnswer(page, id, { secrets: [{ name: "STRIPE_SECRET_KEY", delivery: "brokered", placeholder: "mend_sec_k3v9q2m7x4t8w1z6r5p0n2b8", header: "authorization", hosts: ["api.stripe.com", "files.stripe.com"], ports: [443], methods: ["GET", "POST"] }] });
      await signIn(page, server, ada);
      await page.goto(`${server.url}/p/${id}`);
      await page.getByRole("button", { name: "Where it goes, STRIPE_SECRET_KEY…" }).click();
      const form = page.getByRole("form", { name: "Where STRIPE_SECRET_KEY goes" });
      await form.getByLabel("Hosts", { exact: true }).fill("api.stripe.com");
      await expect(form).toContainText("It only narrows where the value goes, so the value is kept.");
    },
  },
  {
    name: "env-standin-widen",
    says: "Where a secret kept from the agent goes, widened: another host, so the value is asked for again, saying why",
    reach: async ({ page, server, ada }) => {
      const { id } = await aProject({ server, ada });
      await envAnswer(page, id, { secrets: [{ name: "STRIPE_SECRET_KEY", delivery: "brokered", placeholder: "mend_sec_k3v9q2m7x4t8w1z6r5p0n2b8", header: "authorization", hosts: ["api.stripe.com"], ports: [443] }] });
      await signIn(page, server, ada);
      await page.goto(`${server.url}/p/${id}`);
      await page.getByRole("button", { name: "Where it goes, STRIPE_SECRET_KEY…" }).click();
      const form = page.getByRole("form", { name: "Where STRIPE_SECRET_KEY goes" });
      await form.getByLabel("Hosts", { exact: true }).fill("api.stripe.com, files.example.com");
      await expect(form.getByLabel("Its value, given again")).toBeVisible();
    },
  },
  {
    name: "logins-none",
    says: "Logins, none connected",
    reach: async ({ page, server, ada }) => {
      await signIn(page, server, ada);
      await page.goto(`${server.url}/settings/logins`);
      await expect(page.getByText("Not connected. Your Codex sessions wait until you connect a login.")).toBeVisible();
    },
  },
  {
    name: "logins-connected",
    says: "Logins: an API key, a refused setup token, a GitHub login and a refused GitLab one",
    reach: async ({ page, server, ada }) => {
      const now = new Date().toISOString();
      // The API's GET /logins only: not the page /settings/logins, whose path ends the same.
      await page.route(
        (url) => url.pathname === "/logins",
        (r) =>
        r.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            logins: [
              { agent: "codex", kind: "api_key", hint: "1a2b", endpoint_host: "gateway.example.com", state: "ok", connected_at: now },
              { agent: "claude", kind: "token", hint: "9f8e", state: "refused", why: "the provider answered 401: the token was revoked", connected_at: now },
            ],
          }),
        }),
      );
      await page.route(
        (url) => url.pathname === "/git-logins",
        (r) =>
          r.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              logins: [
                { forge: "github", host: "github.com", account: "octo-cat", hint: "1a2b", scopes: "repo, read:org", expires_at: "2027-06-30T12:00:00Z", state: "ok", checked_at: now, connected_at: now },
                { forge: "gitlab", host: "git.example.com", account: "tanuki", hint: "3c4d", state: "refused", why: "GitLab answered 401: the token was revoked", checked_at: now, connected_at: now },
              ],
            }),
          }),
      );
      await signIn(page, server, ada);
      await page.goto(`${server.url}/settings/logins`);
      await expect(page.getByText("The provider refused this login.")).toBeVisible();
      await expect(page.getByText("GitLab at git.example.com refused this token.")).toBeVisible();
    },
  },
  {
    name: "git-login-sso",
    says: "Connect a Git login: GitHub took the token, but single sign-on hasn't approved it",
    reach: async ({ page, server, ada }) => {
      await page.route(
        (url) => url.pathname === "/git-logins",
        (r) =>
          r.request().method() === "POST"
            ? r.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ error: "sso", message: "GitHub at github.com took the token, but an organization of yours enforces single sign-on" }) })
            : r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ logins: [] }) }),
      );
      await signIn(page, server, ada);
      await page.goto(`${server.url}/settings/logins`);
      await page.getByRole("button", { name: "Connect GitHub…" }).click();
      await page.getByLabel("Personal access token").fill("made-up-token-for-the-pictures");
      await page.getByRole("button", { name: "Connect login" }).click();
      await expect(page.getByRole("dialog").getByText("Single sign-on hasn't approved this token.")).toBeVisible();
    },
  },
  {
    name: "logins-connect",
    says: "Connect a login: the dialog, on a server that keeps none",
    reach: async ({ page, server, ada }) => {
      await signIn(page, server, ada);
      await page.goto(`${server.url}/settings/logins`);
      await page.getByRole("button", { name: "Connect Claude Code…" }).click();
      await page.getByLabel("Setup token").fill("made-up-token-for-the-pictures");
      await page.getByRole("button", { name: "Connect login" }).click();
      await expect(page.getByRole("dialog").getByText("This server keeps no logins.")).toBeVisible();
    },
  },
  {
    name: "settings-list",
    says: "Settings: the phone's list, and Account on a desktop",
    reach: async ({ page, server, ada }) => {
      await signIn(page, server, ada);
      await page.goto(`${server.url}/settings`);
      await expect(page.getByRole("heading", { name: "Account" }).or(page.getByRole("heading", { name: "Settings" })).first()).toBeAttached();
    },
  },
  {
    name: "account-menu",
    says: "The account menu, open",
    reach: async ({ page, server, ada }) => {
      await signIn(page, server, ada);
      await page.getByRole("button", { name: /account menu$/ }).click();
      await expect(page.getByRole("menuitem", { name: "Sign out" })).toBeVisible();
    },
  },
  {
    name: "settings-account",
    says: "Settings, Account",
    reach: async ({ page, server, ada }) => {
      await signIn(page, server, ada);
      await page.goto(`${server.url}/settings/account`);
      await expect(page.getByRole("heading", { name: "Account" })).toBeVisible();
    },
  },
  {
    name: "settings-account-delete-blocked",
    says: "Settings › Account: Delete account dialog blocked as last operator and sole owner",
    reach: async ({ page, server, ada }) => {
      await signIn(page, server, ada);
      await page.goto(`${server.url}/settings/account`);
      await page.getByRole("button", { name: "Delete account…" }).click();
      await expect(page.getByRole("alertdialog", { name: "Delete your account?" })).toBeVisible();
      await expect(page.getByText("You are this server's only operator.")).toBeVisible();
    },
  },
  {
    name: "not-found",
    says: "A page that isn't there",
    reach: async ({ page, server, ada }) => {
      await signIn(page, server, ada);
      await page.goto(`${server.url}/settings/nothing`);
      await expect(page.getByRole("heading", { name: "Page not found" })).toBeVisible();
    },
  },
  {
    name: "page-failed",
    says: "A page that didn't load: the server failed",
    reach: async ({ page, server }) => {
      await refuse(page, "/auth/me", 500, "internal", "the server could not answer");
      await page.goto(`${server.url}/`);
      await expect(page.getByRole("heading", { name: "This page didn't load" })).toBeVisible();
    },
    // The router writes the error it showed to the browser's console.
    expects: [/ApiFailure: refused 500 internal/],
  },
  {
    name: "updated",
    says: "Mend was updated under an open page",
    reach: async ({ page, server, ada }) => {
      await signIn(page, server, ada);
      // The page's next file is gone, and the server names another build.
      await page.route("**/assets/settings-account-*", (r) => r.fulfill({ status: 404, body: "gone" }));
      await page.route(`${server.url}/`, (r) => r.fulfill({ status: 200, contentType: "text/html", body: '<meta name="mend-build" content="newer">' }));
      await page.getByRole("link", { name: "Settings" }).click();
      await expect(page.getByRole("heading", { name: "Mend was updated" })).toBeVisible();
    },
    expects: [/a file of the console failed to load: (404|net::ERR_ABORTED) \/assets\/settings-account-/, /Failed to fetch dynamically imported module/],
  },
  {
    name: "projects-several",
    says: "The projects list with both a single-repository project and a 3-repository project (api and 2 more on desktop and phone)",
    reach: async ({ page, server, ada }) => {
      const op = await signInAs(server, ada);
      await op.post("/projects", { name: "checkout", repositories: ["https://github.com/acme/checkout.git"] });
      await op.post("/projects", { name: "storefront", repositories: [...SEVERAL_REPOS], shared: true });
      await signIn(page, server, ada);
      await page.goto(`${server.url}/p`);
      await expect(page.getByRole("link", { name: "storefront" })).toBeVisible();
    },
  },
  {
    name: "session-change-several",
    says: "Change tab of a 3-repository session: api with 2 files and an opened diff, web unchanged, docs removed, plus files outside every repository",
    keepsChanges: true,
    reach: async ({ page, server, ada, pg, scratch }) => {
      const { sid } = await severalSession(server, ada, pg, scratch, {
        web: "unchanged",
        docs: "gone",
        beside: { names: ["scratch.txt", "notes.md"], more: 1 },
      });
      await signIn(page, server, ada);
      await page.goto(`${server.url}/s/${sid}`);
      await page.getByRole("tab", { name: /Change/ }).click();
      await expect(page.getByRole("heading", { name: "api" })).toBeVisible();
      await page.getByRole("button", { name: /src\/total\.ts/ }).click();
      await expect(page.getByRole("group", { name: "Diff of src/total.ts" })).toBeVisible();
      await expect(page.getByRole("heading", { name: "Not in any repository" })).toBeVisible();
    },
  },
  {
    name: "session-change-several-refused",
    says: "Change tab of a session of several where web's checkpoint was refused while api's files still open",
    keepsChanges: true,
    reach: async ({ page, server, ada, pg, scratch }) => {
      const { sid } = await severalSession(server, ada, pg, scratch, { web: "refused", docs: "unchanged" });
      await signIn(page, server, ada);
      await page.goto(`${server.url}/s/${sid}`);
      await page.getByRole("tab", { name: /Change/ }).click();
      await expect(page.getByText("Checkpoint refused", { exact: true })).toBeVisible();
      await page.getByRole("button", { name: /src\/total\.ts/ }).click();
      await expect(page.getByRole("group", { name: "Diff of src/total.ts" })).toBeVisible();
    },
  },
  {
    name: "session-landing-partial",
    says: "Change tab with a partial multi-repository landing (api pushed, web failed, docs nothing, beside files) and an open pull request grouped under api",
    keepsChanges: true,
    reach: async ({ page, server, ada, pg, scratch }) => {
      const { sid, apiHead } = await severalSession(server, ada, pg, scratch, {
        web: "changed",
        docs: "unchanged",
        beside: { names: ["scratch.txt"], more: 2 },
      });
      seedPartialLanding(pg, server, sid, apiHead, { withApiPull: true });
      await signIn(page, server, ada);
      await page.goto(`${server.url}/s/${sid}`);
      await page.getByRole("tab", { name: /Change/ }).click();
      await expect(page.getByText("Some repositories pushed and others didn't.")).toBeVisible();
      await expect(page.getByRole("link", { name: /#14 Update checkout across repos/ })).toBeVisible();
    },
  },
  {
    name: "session-publish-several",
    says: "An agent's multi-repository land consent card: api with a workflow warning and files, web with earlier commits, docs skipped, and beside files",
    keepsChanges: true,
    reach: async ({ page, server, ada, pg, scratch }) => {
      const { op, sid, apiHead, webHead } = await severalSession(server, ada, pg, scratch, { web: "changed", docs: "unchanged" });
      const turn = (await op.post<{ id: string }>(`/sessions/${sid}/prompts`, { text: "Land the checkout fix across repos." })).body.id;
      appendEvent(pg, server, sid, turn, "turn.running", { turn_id: turn });
      appendEvent(pg, server, sid, turn, "turn.request", {
        turn_id: turn,
        request: {
          id: "pub-sev-1",
          ask: "approval",
          kind: "publish",
          title: "Push mend/checkout-fix",
          publish: {
            tool: "land",
            landing: "land-sev-1",
            branch: "mend/checkout-fix",
            repository: "",
            login: "",
            checkpoint: 1,
            commit: "",
            saved_at: "2027-01-01T14:02:09Z",
            files: [],
            parts: [
              {
                name: "api",
                repository: "github.com/acme/api",
                login: "ada-gh",
                commit: apiHead,
                files: [
                  { path: "src/total.ts", status: "modified", added: 1, removed: 1, binary: false },
                  { path: ".github/workflows/ci.yml", status: "modified", added: 2, removed: 0, binary: false },
                ],
                files_count: 2,
                forge_runs: [{ path: ".github/workflows/ci.yml", status: "modified", added: 2, removed: 0, binary: false }],
                forge_runs_count: 1,
                notifies: ["@billing-team", "#41"],
                notifies_count: 2,
              },
              {
                name: "web",
                repository: "github.com/acme/web",
                login: "ada-gh",
                commit: webHead,
                files: [{ path: "src/cart.tsx", status: "modified", added: 1, removed: 1, binary: false }],
                files_count: 1,
                commits: 3,
                earlier: ["old-draft.env"],
              },
            ],
            skipped: ["docs (no changes)"],
            beside: ["scratch.txt"],
            beside_more: 1,
          },
        },
      });
      await signIn(page, server, ada);
      await page.goto(`${server.url}/s/${sid}`);
      await expect(page.getByRole("button", { name: "Push to 2 repositories" })).toBeVisible();
    },
  },
  {
    name: "session-saves-several",
    says: "Saves tab of a multi-repository session showing The code (api and 2 more) in What is saved",
    keepsChanges: true,
    reach: async ({ page, server, ada, pg, scratch }) => {
      const { sid } = await severalSession(server, ada, pg, scratch);
      await page.route(
        (url) => url.pathname === `/sessions/${sid}/saves`,
        (r) =>
          r.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              state: "live",
              label: "saving as it goes",
              last_secs: 130,
              chains: [
                { chain: "repo", n: 12, kind: "mark", secs: 130 },
                { chain: "home", n: 5, kind: "auto", secs: 400 },
              ],
              store: { bytes: 419_430_400, only: 20_971_520, captures: 17, packs: 4, deleting: 0 },
            }),
          }),
      );
      await signIn(page, server, ada);
      await page.goto(`${server.url}/s/${sid}`);
      await page.getByRole("tab", { name: "Saves" }).click();
      await expect(page.getByText("Saved 2 minutes ago. It saves as it goes.")).toBeVisible();
      await page.getByText("What is saved").click();
      await expect(page.getByText("The code (api and 2 more)")).toBeVisible();
    },
  },
  {
    name: "session-saves-export-partial",
    says: "Saves tab of a multi-repository session with a partially exported stale workspace and per-repository export parts",
    keepsChanges: true,
    reach: async ({ page, server, ada, pg, scratch }) => {
      const { sid } = await severalSession(server, ada, pg, scratch);
      await page.route(
        (url) => url.pathname === `/sessions/${sid}/saves`,
        (r) =>
          r.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              state: "live",
              label: "saving as it goes",
              last_secs: 130,
              chains: [
                { chain: "repo", n: 12, kind: "mark", secs: 130 },
                { chain: "home", n: 5, kind: "auto", secs: 400 },
              ],
              stale: [
                {
                  workspace: "s-stale-1",
                  node: "7a2c4e6f-1b3d-4f5a-8c9e-0d1f2a3b4c5d",
                  machine: "mac-mini",
                  label: "not saved · another workspace took over · workspace kept",
                  unsaved: 2,
                  since_secs: 900,
                  can: ["export", "discard"],
                  export: "partial",
                  branch: "mend/export/1a2b3c4d-1",
                  export_why: "web failed",
                  export_parts: [
                    { repository: "api", state: "exported", commit: "4f1c2d9e8b7a" },
                    { repository: "docs", state: "gone" },
                    { repository: "web", state: "failed", why: "GitHub refused the push" },
                  ],
                },
              ],
            }),
          }),
      );
      await signIn(page, server, ada);
      await page.goto(`${server.url}/s/${sid}`);
      await page.getByRole("tab", { name: "Saves" }).click();
      await expect(page.getByText("Partially exported to mend/export/1a2b3c4d-1. Some repositories exported and others didn't. Exporting again tries a new branch.")).toBeVisible();
    },
  },
  {
    name: "console-unavailable",
    says: "The server's page when its console can't be served",
    reach: async ({ page, server }) => {
      await server.restart(join(BUILD_A, "nothing-here"));
      await page.goto(`${server.url}/`);
      await expect(page.getByRole("heading", { name: "The web console isn't available" })).toBeVisible();
    },
    serverPage: true,
  },
];

const THEMES = ["light", "dark"] as const;
const WIDTHS = [
  { name: "desktop", width: 1280, height: 800 },
  { name: "phone", width: 390, height: 844 },
] as const;

/** An ARIA snapshot with what changes each run (ports, ids) named, never shown. */
const normalize = (aria: string): string =>
  aria
    .replace(/127\.0\.0\.1:\d+/g, "HOST")
    // A run's own scratch folder, where a state's repositories are made: new each run.
    .replace(/\/\S*\/mend-web-e2e\/run-[A-Za-z0-9]+\//g, "SCRATCH/")
    // Every day and clock time: a server stamps them with the day the test ran, so a picture
    // taken before midnight fails after it. Where the words are the point, a unit test proves
    // them on a fixed day (src/lib/dates.test.ts, lib.test.ts).
    .replace(/\b\d{1,2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)(?: \d{4})?\b/g, "DAY")
    .replace(/\b\d{1,2}:\d{2}\b/g, "TIME")
    // A password field's value is in the snapshot, though the page shows dots: the rig's made-up
    // ones differ each run.
    .replace(/rig-[0-9a-f]+/g, "PASSWORD")
    // An access key just made, shown once: new each run, and never committed.
    .replace(/mend_[0-9a-f]{64}/g, "mend_KEY")
    // A session's short id, in the commands that follow it.
    .replace(/(mend (?:attach|diff)) [0-9a-f]{8}/g, "$1 ID")
    // …and in the branch a landing with no name goes to, `mend/s-<id>`.
    .replace(/\bs-[0-9a-f]{8}\b/g, "s-ID")
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "UUID")
    // A link's token, new each run: an invitation's or a reset link's, in a link or shown as text.
    .replace(/#[0-9a-f]{64}\b/g, "#TOKEN");

test.describe.configure({ mode: "parallel" });

test.beforeAll(() => {
  mkdirSync(STATES_DIR, { recursive: true });
});

const picture = (state: State) =>
  test(`state: ${state.name}`, async ({ page, server, ada, watched, pg, scratch }) => {
    for (const e of state.expects ?? []) watched.allow(e);
    await page.setViewportSize({ width: 1280, height: 800 });
    await state.reach({ page, server, ada, pg, scratch });
    for (const w of WIDTHS) {
      await page.setViewportSize({ width: w.width, height: w.height });
      if (w.name === "phone" && state.onPhone !== undefined) await state.onPhone(page);
      // Mouse away from the page, so no picture shows a hover.
      await page.mouse.move(0, 0);
      for (const theme of THEMES) {
        await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
        if (state.serverPage !== true) await expect(page.locator("html")).toHaveClass(theme === "dark" ? /dark/ : /^(?!.*dark).*$/);
        await page.screenshot({ path: join(STATES_DIR, `${state.name}--${w.name}--${theme}.png`), fullPage: true, animations: "disabled", caret: "hide" });
        await expectAccessible(page);
      }
      expect(normalize(await page.locator("body").ariaSnapshot())).toMatchSnapshot(`${state.name}--${w.name}.yml`);
    }
    test.info().annotations.push({ type: "says", description: state.says });
  });

for (const state of STATES.filter((s) => s.keepsChanges !== true && s.terminals !== true)) picture(state);

test.describe("states of a server that keeps changes", () => {
  test.use({ keepsChanges: true });
  for (const state of STATES.filter((s) => s.keepsChanges === true)) picture(state);
});

test.describe("states of a server with terminals", () => {
  test.use({ terminals: true });
  for (const state of STATES.filter((s) => s.terminals === true)) picture(state);
});
