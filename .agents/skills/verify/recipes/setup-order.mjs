// Setup in the owner's order (SLNT-1191): Account, Command line, Git access, Agent login,
// Organization, First project, How Mend fits together for the first account; the same without Organization for someone
// who joins from an invitation.
//
//   pnpm verify drive web --recipe setup-order
//
// - Command line (step 2 of 7): waiting with the install and sign-in commands; Skip for now goes to
//   Git access, where the steps say "Skipped" and the full block shows once; a computer signing in
//   lands on the open page through the server's `user` event (no reload), as one ticked line;
//   Continue goes on.
// - Git access: with a computer signed in, one ticked line; the GitHub account section waiting,
//   then connected.
// - Agent login: Mend's command line once above the tabs, the full block while no computer is
//   signed in, then one ticked line; each tab holds only its own command.
// - Organization (step 5 of 7): the name, the runtime choice, a failed save, a real rename, and
//   Continue to First project.
// - First project: no GitHub login, with the connect section; the wait for the list; the list of
//   the person's own login.
// - Joining from an invitation: Command line, step 2 of 6, and six steps with no Organization.
// - The owner choice: the login's own account, then each organization; an organization's
//   repositories, a search within it, and one that shows none.
// - Tab on the first-account form: Name, Email, Password, Confirm password, the button.
// - How long a first list as the caller takes on this stack (a fake GitHub login, so it ends in
//   gh's refusal once the workspace has started).
//
// What is made in the browser, and why: the stack's account always has its CLI signed in and its
// agent logins, and no real GitHub login may be used. So `devices.list`, `platform.sealantIdentity`,
// `github.status`, `github.repos`, `projects.list` and, for one picture, `organization.settings`
// are answered from the server's own answer, changed. The computer that signs in is a device minted
// by hand (the API mints no `cli` device), which the server announces with the `user` event; the
// page's answer calls it a `cli` device. Everything the recipe makes is removed at its end: the
// device, the organization's name, the fake GitHub login. The member it makes stays, as in
// join.

import { FAKES } from "../scripts/fakes.mjs";

const DESKTOP = { width: 1280, height: 900 };
const PHONE = { width: 390, height: 844 };
const HOUR = 3_600_000;
const repository = (name, visibility, hours) => ({
  nameWithOwner: `linus-p/${name}`,
  description: null,
  visibility,
  isFork: false,
  language: null,
  stars: 0,
  pushedAt: new Date(Date.now() - hours * HOUR).toISOString(),
  url: `https://github.com/linus-p/${name}`,
});
const NORTHWIND = [
  { ...repository("checkout-api", "private", 2), nameWithOwner: "northwind/checkout-api" },
  { ...repository("web", "private", 0.4), nameWithOwner: "northwind/web" },
  { ...repository("infra", "private", 30), nameWithOwner: "northwind/infra" },
  { ...repository("checkout-web", "private", 72), nameWithOwner: "northwind/checkout-web" },
];
const REPOSITORIES = [
  repository("checkout-api", "private", 2),
  repository("web", "private", 0.4),
  repository("mobile-app", "private", 3),
  repository("infra", "private", 30),
  repository("design-tokens", "public", 340),
  repository("docs", "public", 500),
  repository("ledger", "private", 600),
];

const visible = (locator) => locator.filter({ visible: true }).first();

/** Marks an answer made here that carries superjson's note of which fields are Dates. */
const DATED = Symbol("dated");
/** The person's logins with these accounts, their dates marked as Dates for the page. */
const withAccounts = (identity, accounts) => ({
  [DATED]: true,
  data: {
    json: { ...identity, accounts },
    meta: {
      values: Object.fromEntries(
        accounts.flatMap((_, index) => [
          [`accounts.${index}.connectedAt`, ["Date"]],
          [`accounts.${index}.updatedAt`, ["Date"]],
        ]),
      ),
    },
  },
});
const expect = (what, ok, seen) => {
  if (!ok) throw new Error(`${what}: ${JSON.stringify(seen)}`);
};

export default async ({ page, web, capture, note, typeSecret, registerSecret }) => {
  const settled = () => page.waitForTimeout(500);
  const setTheme = async (theme) => {
    await page.evaluate(
      (on) => document.documentElement.classList.toggle("dark", on),
      theme === "dark",
    );
    await settled();
  };
  /** Light and dark, desktop and phone. */
  const all = async (name) => {
    for (const [viewport, size] of [
      ["desktop", DESKTOP],
      ["phone", PHONE],
    ]) {
      await page.setViewportSize(size);
      await settled();
      for (const theme of ["light", "dark"]) {
        await setTheme(theme);
        await capture(`${name}-${viewport}-${theme}`);
      }
    }
    await setTheme("light");
    await page.setViewportSize(DESKTOP);
    await settled();
  };
  const hydrated = async () => {
    await page.waitForFunction(() => window["__TSR_ROUTER__"] !== undefined);
    await page.waitForFunction(() =>
      [...document.querySelectorAll("a[href], button, textarea")].some((element) =>
        Object.keys(element).some((key) => key.startsWith("__reactProps")),
      ),
    );
  };
  const open = async (path) => {
    await page.goto(`${web}${path}`);
    await hydrated();
    await page.waitForTimeout(1_500);
    await hydrated();
  };
  const go = async (to) => {
    await page.evaluate((path) => window["__TSR_ROUTER__"].navigate({ to: path }), to);
    await page.waitForURL((url) => url.pathname === to, { timeout: 30_000 });
  };
  const text = (words) => visible(page.getByText(words));
  const button = (name) => visible(page.getByRole("button", { name, exact: true }));
  const heading = (name) => page.getByRole("heading", { name, level: 1 }).waitFor();
  const commands = async () =>
    (
      await page
        .locator('[data-slot="copy-field-value"]')
        .filter({ visible: true })
        .allTextContents()
    )
      .map((one) => one.trim())
      .filter(Boolean);
  const stepsList = () => page.getByRole("list", { name: "Setup steps" });
  const stepNames = async () =>
    (await stepsList().locator("li").allTextContents()).map((one) => one.trim());
  const call = (path, input, kind = "query") =>
    page.evaluate(
      async ({ path: route, input: value, kind: verb }) => {
        let target = window["__TSR_ROUTER__"].options.context.trpcClient;
        for (const part of route.split(".")) target = target[part];
        return target[verb](value);
      },
      { path, input, kind },
    );
  const api = (method, url, body) =>
    page.evaluate(
      async ({ verb, address, payload }) => {
        const response = await fetch(address, {
          method: verb,
          headers: { "content-type": "application/json" },
          ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
        });
        const read = await response.text();
        return { status: response.status, body: read === "" ? null : JSON.parse(read) };
      },
      { verb: method, address: url, payload: body },
    );
  /** Reads a query again, as the `user` event makes the page do. */
  const readAgain = (key) =>
    page.evaluate(
      (queryKey) =>
        window["__TSR_ROUTER__"].options.context.queryClient.invalidateQueries({ queryKey }),
      key,
    );

  // Chosen tRPC reads, answered from the server's own answer, changed; `held` delays one.
  let answers = {};
  let held = null;
  let devicesReads = 0;
  await page.route("**/trpc/**", async (route) => {
    const url = new URL(route.request().url());
    const paths = decodeURIComponent(url.pathname.replace(/^\/trpc\//, "")).split(",");
    if (paths.includes("devices.list")) devicesReads += 1;
    if (!paths.some((path) => path in answers)) return route.continue();
    if (held !== null && paths.includes(held.path)) await held.until;
    const response = await route.fetch();
    const body = await response.json();
    const entries = Array.isArray(body) ? body : [body];
    // A batch's inputs, by position: `{ "0": { json: … } }` (one call sends its input bare).
    const sentBody = route.request().postDataJSON() ?? {};
    const inputAt = (at) =>
      Array.isArray(body) ? sentBody?.[String(at)]?.json : (sentBody?.json ?? sentBody?.[0]?.json);
    paths.forEach((path, at) => {
      const answer = answers[path];
      if (answer === undefined) return;
      const real = entries[at]?.result?.data;
      const json = answer(real?.json, inputAt(at));
      // An answer with dates says so the way superjson does (`withDates`).
      entries[at] = {
        result: {
          data: json === real?.json ? real : json?.[DATED] === true ? json.data : { json },
        },
      };
    });
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(Array.isArray(body) ? entries : entries[0]),
    });
  });

  await page.setViewportSize(DESKTOP);
  await page.addInitScript(() => localStorage.setItem("mend-theme", "light"));
  await open("/");
  const me = await call("organization.current");
  expect("the stack's account is the first account", me.operator && me.role === "owner", me);
  const organization = me.organization.name;
  const suffix = Math.random().toString(36).slice(2, 6);
  const computer = `linus-mbp-${suffix}`;
  let minted = null;
  let renamed = false;
  let githubAccount = null;

  // Which `cli` devices the page sees: none, or the one this recipe mints.
  let cliShown = "none";
  answers["devices.list"] = (list) =>
    (list ?? [])
      .filter((device) => device.platform !== "cli")
      .map((device) =>
        device.name === computer && cliShown === "minted" ? { ...device, platform: "cli" } : device,
      );
  // No agent login and no GitHub login: setup as a new person has it.
  answers["platform.sealantIdentity"] = (identity) => ({ ...identity, accounts: [] });
  // A Mend key, as the frames draw Git access.
  answers["git.access"] = (access) => ({ ...access, mode: "mend-key" });
  await page.evaluate((id) => {
    localStorage.removeItem(`mend-setup-skipped-command-line:${id}`);
    // Where setup is remembered now (SLNT-1210): the Command line skip and an ended setup.
    document.cookie = "mend-setup=; path=/; max-age=0";
    // The furthest step reached and how the last step was left. The driver keeps this browser's
    // storage between runs, so an earlier run (one cut short too) would otherwise draw the steps
    // it passed as "Skipped" here: Agent login reads skipped once reached past, since the page
    // is answered with no agent login (SLNT-1507).
    localStorage.removeItem(`mend-setup-reached:${id}`);
    localStorage.removeItem(`mend-setup-nouns:${id}`);
  }, me.userId);

  try {
    // ---- Command line, waiting.
    await go("/welcome/command-line");
    await heading("Mend's command line");
    await text("Step 2 of 7").waitFor({ state: "attached" });
    const origin = new URL(web).origin;
    const waiting = await commands();
    expect(
      "the install and sign-in commands",
      waiting.join(" | ") === `npm install --global @sealant/mend | mend login --url ${origin}`,
      waiting,
    );
    await text(/Waiting for your computer to sign in · \d+s/).waitFor();
    expect("Continue waits", await button("Continue").isDisabled(), "enabled");
    expect("seven steps", (await stepNames()).length === 7, await stepNames());
    note(
      `/welcome/command-line: 'Mend's command line', step 2 of 7, '${waiting.join("' and '")}' with Copy command, 'Waiting for your computer to sign in · Ns', Continue disabled, Skip for now`,
    );
    await all("cli-waiting");

    // ---- Skip: Git access shows "Skipped" and the full block once.
    await button("Skip for now").click();
    await page.waitForURL((url) => url.pathname === "/welcome/git-access");
    await heading("Git access");
    // The step this skip made, read by its own link: an account whose setup holds other skips
    // (Agent login, from an earlier run) lists more than one "Skipped" (SLNT-1507).
    const commandLine = stepsList().getByRole("link", { name: "Command line, skipped" });
    await commandLine.getByText("Skipped", { exact: true }).waitFor({ state: "attached" });
    const skipped = await commands();
    expect(
      "the sign-in command once on Git access after a skip",
      skipped.filter((one) => one.startsWith("mend login --url")).length === 1,
      skipped,
    );
    await text("GitHub account").waitFor();
    await text(/Waiting for GitHub to connect · \d+s/).waitFor();
    note(
      `Skip for now went to /welcome/git-access: Command line reads 'Skipped' under the steps; Git access shows Mend's command line once (${skipped.join(", ")}) and the GitHub account section waiting`,
    );
    await all("git-cli-skipped");

    // ---- Command line, signed in through the event.
    await go("/welcome/command-line");
    await heading("Mend's command line");
    cliShown = "minted";
    const before = devicesReads;
    const mint = await api("POST", "/api/me/devices", { name: computer, platform: "other" });
    expect("minting the device", mint.status === 200, mint.status);
    registerSecret("minted-device-token", mint.body.token);
    minted = mint.body.device.id;
    await text(`Mend's command line is signed in on ${computer}.`).waitFor({ timeout: 30_000 });
    expect("the page read the devices again by itself", devicesReads > before, devicesReads);
    expect("Continue opens", !(await button("Continue").isDisabled()), "disabled");
    expect("no Skip once signed in", (await button("Skip for now").count()) === 0, "Skip shown");
    note(
      `a device '${computer}' minted on the server (answered as a cli device) reached the open page through the user event: devices.list read again with no reload, 'Mend's command line is signed in on ${computer}.', Continue enabled, no Skip`,
    );
    await all("cli-signed-in");
    await button("Continue").click();
    await page.waitForURL((url) => url.pathname === "/welcome/git-access");

    // ---- Git access: one ticked line, GitHub waiting then connected. The key "works" from an
    // answer made in the browser (no key is added to GitHub), as in git-access.
    await heading("Git access");
    await page.route("**/trpc/git.checkKey**", (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify([
          {
            result: {
              data: {
                json: {
                  state: "accepted",
                  githubLogin: "linus-p",
                  deployKeyRepository: null,
                  observed:
                    "Hi linus-p! You've successfully authenticated, but GitHub does not provide shell access.",
                  checkedAt: new Date().toISOString(),
                },
                meta: { values: { checkedAt: ["Date"] } },
              },
            },
          },
        ]),
      }),
    );
    await page
      .getByRole("button", { name: /^(Check access|Check again|Try again)$/ })
      .first()
      .click();
    await text("Mend reached GitHub as linus-p.").waitFor();
    await page.unroute("**/trpc/git.checkKey**");
    await stepsList().getByText(computer, { exact: true }).waitFor({ state: "attached" });
    const signedInCommands = await commands();
    expect(
      "no install or sign-in line once signed in",
      !signedInCommands.some((one) => one.startsWith("mend login") || one.startsWith("npm ")),
      signedInCommands,
    );
    await text(
      "Without GitHub, you paste a repository's address in the First project step.",
    ).waitFor();
    note(
      `Git access: '${computer}' under Command line, one ticked line, 'mend connect github' alone, 'Waiting for GitHub to connect', the note 'Without GitHub, you paste a repository's address in the First project step.'`,
    );
    await all("git-github-waiting");
    const connectedAt = new Date().toISOString();
    githubAccount = null;
    answers["platform.sealantIdentity"] = (identity) =>
      withAccounts(identity, [
        {
          id: `fixture-github-${suffix}`,
          provider: "github",
          name: "linus-p",
          kind: "gh-cli-token",
          status: "active",
          metadata: { login: "linus-p" },
          connectedAt,
          updatedAt: connectedAt,
          lastUsedAt: null,
          isDefault: true,
        },
      ]);
    await readAgain([["platform", "sealantIdentity"]]);
    await text("GitHub connected as linus-p.").waitFor();
    note("fixture, a GitHub login connected: 'GitHub connected as linus-p.' with when, no note");
    await all("git-github-connected");

    // ---- Agent login: the block once above the tabs, then one ticked line.
    cliShown = "none";
    await readAgain([["devices", "list"]]);
    await go("/welcome/agent-login");
    await heading("Agent login");
    await text("Step 4 of 7").waitFor({ state: "attached" });
    const claudeBlock = await commands();
    expect(
      "the full block once, then the tab's own command",
      claudeBlock.join(" | ") ===
        `npm install --global @sealant/mend | mend login --url ${origin} | mend connect claude`,
      claudeBlock,
    );
    await all("agent-cli-not-signed-in");
    await page.getByRole("tab", { name: "Codex", exact: true }).click();
    await page.getByText("mend connect claude", { exact: true }).waitFor({ state: "detached" });
    const codexBlock = await commands();
    expect("Codex's own command", codexBlock.at(-1) === "mend connect codex", codexBlock);
    note(
      `Agent login, no computer signed in: '${claudeBlock.join("', '")}' (Claude Code), then '${codexBlock.at(-1)}' alone in the Codex tab, the block above the tabs once`,
    );
    cliShown = "minted";
    await readAgain([["devices", "list"]]);
    await text(`Mend's command line is signed in on ${computer}.`).waitFor();
    const codexSigned = await commands();
    expect(
      "one command per tab once signed in",
      codexSigned.join(" | ") === "mend connect codex",
      codexSigned,
    );
    await all("agent-cli-signed-in-codex");
    await page.getByRole("tab", { name: "Claude Code", exact: true }).click();
    await page.getByText("mend connect codex", { exact: true }).waitFor({ state: "detached" });
    const claudeSigned = await commands();
    expect(
      "one command per tab once signed in",
      claudeSigned.join(" | ") === "mend connect claude",
      claudeSigned,
    );
    note(
      "Agent login, signed in: one ticked line above the tabs; each tab holds only its own command",
    );
    await all("agent-cli-signed-in-claude");
    await button("Skip for now").click();
    await page.waitForURL((url) => url.pathname === "/welcome/organization");

    // ---- Organization, step 5 of 7.
    await heading("Your organization");
    await text("Step 5 of 7").waitFor({ state: "attached" });
    const nameField = page.getByLabel("Name", { exact: true });
    expect(
      "the name the server gave it",
      (await nameField.inputValue()) === organization,
      await nameField.inputValue(),
    );
    const settings = await call("organization.settings");
    note(`the server offers ${JSON.stringify(settings.sessionRuntime.offered)} for sessions`);
    if (settings.sessionRuntime.offered.length < 2) {
      expect(
        "no runtime section with one runtime",
        (await page.getByText("Where sessions run").count()) === 0,
        "shown",
      );
      await all("org-name");
      answers["organization.settings"] = (view) => ({
        ...view,
        sessionRuntime: { ...view.sessionRuntime, offered: ["docker", "boat"] },
      });
      await readAgain([["organization", "settings"]]);
      await text("Where sessions run").waitFor();
      note(
        "fixture, a server that offers Docker and Boat: 'Where sessions run' with the Runtime page's two lines",
      );
      await all("org-runtimes");
      delete answers["organization.settings"];
      await readAgain([["organization", "settings"]]);
      await page.getByText("Where sessions run").waitFor({ state: "detached" });
    } else {
      await text("Where sessions run").waitFor();
      await all("org-runtimes");
    }
    const newName = `${organization} ${suffix}`;
    await nameField.fill(newName);
    await page.route("**/trpc/organization.rename**", (route) => route.abort("connectionrefused"));
    await button("Continue").click();
    await text("Mend didn't save the name.").waitFor();
    note(
      "a rename the server didn't answer: 'Mend didn't save the name.' in an Inline alert; the page stays",
    );
    await all("org-failed");
    await page.unroute("**/trpc/organization.rename**");
    await button("Continue").click();
    await page.waitForURL((url) => url.pathname === "/welcome/first-project", { timeout: 30_000 });
    renamed = true;
    const after = await call("organization.current");
    expect(
      "the organization was renamed",
      after.organization.name === newName,
      after.organization.name,
    );
    note(`Continue renamed the organization to '${newName}' and went to /welcome/first-project`);

    // ---- First project: no GitHub login, then the list.
    answers["projects.list"] = () => [];
    answers["github.status"] = () => ({
      available: false,
      authenticated: false,
      login: null,
      detail: null,
    });
    answers["platform.sealantIdentity"] = (identity) => ({ ...identity, accounts: [] });
    await readAgain([["projects"]]);
    await readAgain([["github"]]);
    await readAgain([["platform", "sealantIdentity"]]);
    await open("/welcome/first-project");
    await heading("Add a project");
    await text("Step 6 of 7").waitFor({ state: "attached" });
    await stepsList().getByText(newName, { exact: true }).waitFor({ state: "attached" });
    await text(/Waiting for GitHub to connect · \d+s/).waitFor();
    await button("Paste a Git URL instead").waitFor();
    note(
      `First project with no GitHub login: the GitHub account section in place of the list, above 'Paste a Git URL instead'; '${newName}' under Organization`,
    );
    await all("project-no-github");

    const gate = Promise.withResolvers();
    held = { path: "github.owners", until: gate.promise };
    answers["github.status"] = () => ({
      available: true,
      authenticated: true,
      login: "linus-p",
      detail: null,
    });
    answers["github.owners"] = () => ({
      login: "linus-p",
      owners: [
        { login: "linus-p", kind: "user" },
        { login: "acme", kind: "organization" },
        { login: "northwind", kind: "organization" },
      ],
    });
    // Each owner's repositories: linus-p owns two, northwind holds the frame's, acme shows none.
    answers["github.repos"] = (_real, sent) =>
      sent?.owner === "northwind"
        ? NORTHWIND
        : sent?.owner === "acme"
          ? []
          : REPOSITORIES.slice(0, 2);
    answers["platform.sealantIdentity"] = (identity) =>
      withAccounts(identity, [
        {
          id: `fixture-github-${suffix}`,
          provider: "github",
          name: "linus-p",
          kind: "gh-cli-token",
          status: "active",
          metadata: { login: "linus-p" },
          connectedAt,
          updatedAt: connectedAt,
          lastUsedAt: null,
          isDefault: true,
        },
      ]);
    await readAgain([["platform", "sealantIdentity"]]);
    await readAgain([["github"]]);
    await text(/Asking GitHub which organizations linus-p belongs to · \d+s/).waitFor();
    await text(/Mend asks GitHub for your account and its organizations/).waitFor();
    await page.waitForTimeout(3_000);
    note(
      "fixture, a GitHub login connected: the page waits, 'Asking GitHub which organizations linus-p belongs to · Ns', and says what Mend asks GitHub for",
    );
    await capture("project-list-waiting-desktop-light");
    gate.resolve();
    held = null;
    await text("Repositories linus-p owns").waitFor();
    await text("linus-p/checkout-api").waitFor({ state: "attached" });
    note(
      "the list arrived without a reload: the owner choice on linus-p, 'Repositories linus-p owns'",
    );
    await all("project-list-own");
    const owner = visible(page.getByRole("combobox", { name: "Whose repositories" }));
    await owner.click();
    await page.getByRole("option").first().waitFor();
    const offered = (await page.getByRole("option").allTextContents()).map((one) => one.trim());
    expect(
      "the login's own account first, then its organizations",
      offered.length === 3 && offered[0].startsWith("linus-p"),
      offered,
    );
    await capture("project-owner-menu-desktop-light");
    await page.getByRole("option", { name: /^northwind/ }).click();
    await text("Repositories in northwind").waitFor();
    await text("northwind/infra").waitFor({ state: "attached" });
    note(
      `the owner choice offers ${offered.join(", ")}; northwind lists its repositories, 'Repositories in northwind'`,
    );
    await all("project-list-northwind");
    await visible(page.getByRole("searchbox", { name: "Search repositories" })).fill("checkout");
    await text("northwind/checkout-web").waitFor({ state: "attached" });
    note("a search for 'checkout' looks within northwind");
    await owner.click();
    await page.getByRole("option", { name: /^acme/ }).waitFor();
    await page.getByRole("option", { name: /^acme/ }).click();
    await text("No repositories in acme for linus-p.").waitFor();
    note(
      "acme shows no repositories: 'No repositories in acme for linus-p.' and that acme may need to approve GitHub CLI",
    );
    await all("project-list-acme-empty");
  } finally {
    delete answers["github.repos"];
    held = null;
    if (renamed)
      await call("organization.rename", { name: organization }, "mutate").catch(() => undefined);
    if (minted !== null) await api("DELETE", `/api/me/devices/${minted}`).catch(() => undefined);
  }
  note(`put back: the organization's name '${organization}', the minted device revoked`);

  // ---- How long a first list as the caller takes here: a fake GitHub login, so gh refuses it once
  // the workspace has started.
  answers = {};
  const connect = await api("POST", "/api/me/sealant/accounts", {
    provider: "github",
    secret: FAKES.github,
  });
  if (connect.status === 200) {
    githubAccount = connect.body.id;
    try {
      const status = await api("GET", "/api/github/status");
      note(
        `with a GitHub login connected, /api/github/status answered ${JSON.stringify(status.body)}`,
      );
      const askedOwners = Date.now();
      const owners = await api("GET", "/api/github/owners");
      note(
        `a first /api/github/owners as the caller took ${((Date.now() - askedOwners) / 1000).toFixed(1)} s and answered ${owners.status}: ${JSON.stringify(owners.body).slice(0, 300)}`,
      );
      const started = Date.now();
      const listed = await api("GET", "/api/github/repos");
      note(
        `a first /api/github/repos as the caller took ${((Date.now() - started) / 1000).toFixed(1)} s and answered ${listed.status}: ${JSON.stringify(listed.body).slice(0, 300)}`,
      );
      const again = Date.now();
      await api("GET", "/api/github/repos");
      note(`a second one took ${((Date.now() - again) / 1000).toFixed(1)} s`);
    } finally {
      await api("DELETE", `/api/me/sealant/accounts/${githubAccount}`);
      note("the fake GitHub login was removed");
    }
  } else {
    note(
      `the platform refused a fake GitHub login (${connect.status}: ${JSON.stringify(connect.body?.message ?? connect.body?._tag ?? null)}): no first list as the caller can be timed on a local stack`,
    );
  }

  // ---- Joining from an invitation: six steps, no Organization.
  const invitation = await api("POST", "/api/organization/invitations", { role: "member" });
  expect("an invitation", invitation.status === 200, invitation.status);
  registerSecret("setup-order-invitation", invitation.body.token);
  const owner = await page.context().cookies();
  await page.context().clearCookies();

  // ---- The first-account form: Tab goes from one field to the next, past the Show password
  // buttons. A server with no accounts is answered in the browser (`platform.instance`).
  await page.route("**/trpc/platform.instance**", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify([
        { result: { data: { json: { users: "none", registration: "open" } } } },
      ]),
    }),
  );
  await open("/login");
  await heading("Create the first account");
  await text("Step 1 of 7").waitFor({ state: "attached" });
  await text("You name the organization later in setup.").waitFor();
  await page.getByRole("textbox", { name: "Name" }).focus();
  const focused = () =>
    page.evaluate(() => {
      const element = document.activeElement;
      if (element === null) return "nothing";
      const label = element instanceof HTMLInputElement ? element.labels?.[0]?.textContent : null;
      return (label ?? element.getAttribute("aria-label") ?? element.textContent ?? "").trim();
    });
  const landed = [await focused()];
  for (const _ of [1, 2, 3, 4]) {
    await page.keyboard.press("Tab");
    landed.push(await focused());
  }
  expect(
    "Tab from field to field",
    landed.join(" → ") ===
      "Name → Email → Password → Confirm password → Create account and continue",
    landed,
  );
  expect(
    "the Show password buttons are still there, with their names",
    (await page.getByRole("button", { name: "Show password" }).count()) === 2,
    "missing",
  );
  note(
    `the first-account form, Tab from Name: ${landed.join(" → ")}; the Show password buttons are skipped and keep their names`,
  );
  await all("first-account");
  await page.unroute("**/trpc/platform.instance**");

  await open(`/join#${invitation.body.token}`);
  await page.getByRole("textbox", { name: "Name" }).fill("Mae Verify");
  await page.getByRole("textbox", { name: "Email" }).fill(`mae-${suffix}@example.invalid`);
  await typeSecret(
    page.getByLabel("Password", { exact: true }),
    "joiner-password",
    `joiner-${suffix}-password`,
  );
  await typeSecret(
    page.getByLabel("Confirm password"),
    "joiner-password",
    `joiner-${suffix}-password`,
  );
  await button("Create account and join").click();
  await page.waitForURL((url) => url.pathname === "/welcome/command-line", { timeout: 60_000 });
  await hydrated();
  await heading("Mend's command line");
  await text("Step 2 of 6").waitFor({ state: "attached" });
  const joined = await stepNames();
  expect(
    "six steps and no Organization",
    joined.length === 6 && !joined.some((one) => one.startsWith("Organization")),
    joined,
  );
  note(
    `a person who joined landed on /welcome/command-line: step 2 of 6, steps ${joined.join(" · ")}`,
  );
  await all("join-cli-waiting");
  // The member has no GitHub login and doesn't run the server: the list says to connect one, and
  // never shows the server's own gh account's repositories.
  const memberRepos = await api("GET", "/api/github/repos");
  expect(
    "a member with no GitHub login is told to connect one",
    memberRepos.status === 422 && JSON.stringify(memberRepos.body).includes("mend connect github"),
    memberRepos,
  );
  const memberStatus = await api("GET", "/api/github/status");
  expect(
    "no GitHub login for the member",
    memberStatus.body?.authenticated === false,
    memberStatus,
  );
  note(
    `as the member, /api/github/repos answered ${memberRepos.status}: ${JSON.stringify(memberRepos.body)}; /api/github/status reads authenticated false`,
  );
  await page.context().clearCookies();
  await page.context().addCookies(owner);
};
