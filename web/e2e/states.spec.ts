import { mkdirSync } from "node:fs";
import { join } from "node:path";

import type { Page } from "@playwright/test";

import { invite, signInAs } from "./api.ts";
import { BUILD_A } from "./builds.ts";
import { expect, expectAccessible, test, type Fixtures } from "./fixtures.ts";
import { madeUpPassword, type Person, type Server } from "./rig.ts";
import { STATES_DIR } from "./sheet.ts";

/**
 * Every state of every screen this console has, each photographed in light and dark, at 1280 and
 * 390 px wide (DESIGN.md: every screen works in both themes and at phone width). The pictures go to
 * `e2e/.out/states` with a contact sheet (`index.html`), kept by CI as the `console-states`
 * artifact; they are not committed. What each state says and offers, its ARIA snapshot, is
 * committed under `e2e/aria`, so a lost button or word fails here. Each state is checked with axe in
 * both themes. All data is made up.
 */

interface Ctx extends Pick<Fixtures, "server" | "ada"> {
  readonly page: Page;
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
}

const signIn = async (page: Page, server: Server, who: Pick<Person, "login" | "password">) => {
  await page.goto(`${server.url}/sign-in`);
  await page.getByLabel("Login").fill(who.login);
  await page.getByLabel("Password", { exact: true }).fill(who.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("heading", { level: 1 })).not.toHaveText("Sign in");
};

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
    reach: async ({ page, server }) => {
      await page.goto(`${server.url}/sign-in`);
      await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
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
      await expect(page.getByRole("heading", { name: "No sessions here yet" })).toBeVisible();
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
    // A password field's value is in the snapshot, though the page shows dots: the rig's made-up
    // ones differ each run.
    .replace(/rig-[0-9a-f]+/g, "PASSWORD")
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "UUID")
    .replace(/\/url: .*$/gm, (m) => m.replace(/#[0-9a-f]{64}/, "#TOKEN"));

test.describe.configure({ mode: "parallel" });

test.beforeAll(() => {
  mkdirSync(STATES_DIR, { recursive: true });
});

for (const state of STATES) {
  test(`state: ${state.name}`, async ({ page, server, ada, watched }) => {
    for (const e of state.expects ?? []) watched.allow(e);
    await page.setViewportSize({ width: 1280, height: 800 });
    await state.reach({ page, server, ada });
    for (const w of WIDTHS) {
      await page.setViewportSize({ width: w.width, height: w.height });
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
}
