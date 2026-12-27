// Sentry in the web app (SLNT-1764, ADR 0033): Settings → the organization → Integrations → Sentry,
// a project's General → Sentry, and the `sentry` row of Settings → MCP servers.
//
//   pnpm verify drive web --recipe settings-sentry
//
// A stack has no Sentry. Real on the stack: both Not connected states, and Connect Sentry… refusing
// this machine's own address and, sent to sentry.io for real, a token Sentry does not know. Recorded
// answers (tRPC answers the recipe writes): a connection that can only read and one that can write,
// the owner's switch, the projects and environments Sentry lists, a project's choice, a member's
// view, and reads that fail. The flow organization.new-web-sentry runs the rest with a real token.
const DESKTOP = { width: 1280, height: 1000 };
const PHONE = { width: 390, height: 844 };
const INTEGRATIONS = "/settings/organization/integrations";
// Not a secret: Sentry answers it 401.
const FAKE_TOKEN = "mendVerifyFake-not-a-sentry-token";

const visible = (locator) => locator.filter({ visible: true }).first();
const READ = ["org:read", "project:read", "event:read"];
const connection = (part = {}) => ({
  url: "https://sentry.northwind.example",
  organizationSlug: "northwind",
  organizationName: "Northwind",
  scopes: READ,
  tokenCanWrite: false,
  allowAgentWrites: false,
  updatedAt: "2026-12-27T00:00:00.000Z",
  ...part,
});
const dated = (json, path) => ({ json, meta: { values: { [path]: ["Date"] } } });
const statusOf = (part) => dated({ connection: connection(part) }, "connection.updatedAt");

export default async ({ page, web, capture, note, typeSecret }) => {
  const heading = (name) => visible(page.getByRole("heading", { name, exact: true })).waitFor();
  const navigate = (to) => page.evaluate((href) => window["__TSR_ROUTER__"].navigate({ href }), to);
  const clearCache = () =>
    page.evaluate(() => window["__TSR_ROUTER__"].options.context.queryClient.clear());
  const reopen = async (to, title) => {
    await navigate("/settings/profile");
    await heading("Profile");
    await clearCache();
    await navigate(to);
    await heading(title);
  };
  const shot = async (name) => {
    await page.mouse.move(1, 1);
    await page.waitForTimeout(500);
    await capture(name);
  };
  const paint = (theme) =>
    page.evaluate((on) => document.documentElement.classList.toggle("dark", on), theme === "dark");
  const bothThemes = async (name) => {
    await shot(`${name}-light`);
    await paint("dark");
    await shot(`${name}-dark`);
    await paint("light");
  };
  const noSideways = async (where) => {
    const over = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    if (over > 0) throw new Error(`${where} scrolls ${over}px sideways at 390px`);
  };
  const button = (name) => visible(page.getByRole("button", { name, exact: true }));
  const dialog = visible(page.getByRole("dialog"));

  // --- tRPC answers this recipe writes, by procedure ---------------------------------------------
  const stubs = new Map();
  const sent = new Map();
  await page.route("**/trpc/**", async (route) => {
    const url = new URL(route.request().url());
    const paths = decodeURIComponent(url.pathname.replace(/^\/trpc\//, "")).split(",");
    for (const path of paths) sent.set(path, route.request().postData());
    if (!paths.some((path) => stubs.has(path))) return route.continue();
    const real = paths.every((path) => stubs.has(path) && stubs.get(path).edit === undefined)
      ? null
      : await route.fetch();
    const body = real === null ? [] : await real.json();
    const answers = Array.isArray(body) ? body : [body];
    let failed = false;
    const out = paths.map((path, at) => {
      const stub = stubs.get(path);
      if (stub === undefined) return answers[at];
      if (stub.edit !== undefined) return { result: { data: stub.edit(answers[at].result.data) } };
      if (stub.error === undefined) return { result: { data: stub } };
      failed = true;
      return {
        error: {
          json: {
            message: stub.error,
            code: -32603,
            data: { code: "UNPROCESSABLE_CONTENT", httpStatus: 422 },
          },
        },
      };
    });
    await route.fulfill({
      status: failed ? (paths.length === 1 ? 422 : 207) : 200,
      contentType: "application/json",
      body: JSON.stringify(url.searchParams.has("batch") ? out : out[0]),
    });
  });

  await page.emulateMedia({ colorScheme: "light" });
  await page.setViewportSize(DESKTOP);
  await page.goto(`${web}/settings/profile`);
  await page.waitForFunction(() => window["__TSR_ROUTER__"] !== undefined, null, {
    timeout: 90_000,
  });
  await page.waitForTimeout(1_500);
  const projects = await page.evaluate(() =>
    window["__TSR_ROUTER__"].options.context.trpcClient.projects.list.query(),
  );
  const projectId = (projects.projects ?? projects)[0].id;
  const general = `/projects/${projectId}/settings/general`;

  // --- As the stack is: not connected -------------------------------------------------------------
  await navigate(general);
  await heading("General");
  const section = visible(page.getByRole("region", { name: "Sentry", exact: true }));
  await section.getByText("Not connected", { exact: true }).waitFor();
  await section.scrollIntoViewIfNeeded();
  note("a project's General says Sentry is not connected and links to Integrations");
  await shot("sentry-project-not-connected-desktop-light");
  await section.getByRole("link", { name: "Organization → Integrations" }).click();
  await heading("Integrations");
  await visible(page.getByText(/^Not connected\. Connect Sentry Cloud or your own/)).waitFor();

  // --- Connect Sentry…: refused before and after it is sent ----------------------------------------
  await button("Connect Sentry…").click();
  await heading("Connect Sentry");
  await dialog.getByLabel("Data region").waitFor();
  await bothThemes("sentry-connect-cloud-desktop");
  await dialog.getByRole("radio", { name: /^Your own server/ }).click();
  await dialog.getByLabel("Sentry URL").fill("https://localhost");
  await dialog.getByLabel("Organization slug").fill("northwind");
  await typeSecret(dialog.getByLabel("Auth token"), "sentry-fake-token", FAKE_TOKEN);
  await dialog.getByRole("button", { name: "Connect Sentry" }).click();
  await dialog
    .getByRole("alert")
    .getByText(/can both reach/)
    .waitFor();
  note(`own server at https://localhost: "${await dialog.getByRole("alert").innerText()}"`);
  await shot("sentry-connect-own-refused-desktop-light");
  await dialog.getByRole("radio", { name: /^Sentry Cloud/ }).click();
  const answered = page.waitForResponse((response) => response.url().includes("sentry.connect"));
  await dialog.getByRole("button", { name: "Connect Sentry" }).click();
  await answered;
  await dialog.getByRole("alert").waitFor();
  note(
    `a token sentry.io does not know, sent for real: "${await dialog.getByRole("alert").innerText()}"`,
  );
  await shot("sentry-connect-token-refused-desktop-light");
  await page.setViewportSize(PHONE);
  await noSideways("Connect Sentry");
  await shot("sentry-connect-phone-light");
  await page.setViewportSize(DESKTOP);
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await reopen(INTEGRATIONS, "Integrations");
  await visible(page.getByText(/^Not connected\. Connect Sentry Cloud/)).waitFor();
  note("after both refusals Sentry still reads Not connected");

  // --- Connected, with a token that only reads (recorded) -------------------------------------------
  stubs.set("sentry.orgStatus", statusOf());
  stubs.set("sentry.projects", {
    json: {
      projects: ["checkout-api", "checkout-web", "ledger", "mobile"].map((slug, at) => ({
        id: String(at),
        slug,
        name: slug,
        platform: null,
      })),
      truncated: false,
    },
  });
  stubs.set("sentry.environments", { json: { environments: ["production", "staging"] } });
  await reopen(INTEGRATIONS, "Integrations");
  await visible(page.getByText(/^Connected to the Northwind organization on/)).waitFor();
  await visible(page.getByText("4 projects", { exact: true })).waitFor();
  const agents = visible(page.getByRole("switch", { name: "Agents can change Sentry issues" }));
  if (!(await agents.isDisabled())) throw new Error("the switch is open without event:write");
  await agents.scrollIntoViewIfNeeded();
  note("connected (recorded): server, 4 projects, 3 scopes, and the switch closed: no event:write");
  await bothThemes("sentry-connected-desktop");
  await page.setViewportSize(PHONE);
  await agents.scrollIntoViewIfNeeded();
  await noSideways("Integrations");
  await bothThemes("sentry-connected-phone");
  await page.setViewportSize(DESKTOP);

  // --- A token that can write: the owner's switch (recorded) ----------------------------------------
  const writes = { scopes: [...READ, "event:write"], tokenCanWrite: true };
  stubs.set("sentry.orgStatus", statusOf(writes));
  await reopen(INTEGRATIONS, "Integrations");
  stubs.set("sentry.setAgentWrites", dated(connection(writes), "updatedAt"));
  stubs.set("sentry.orgStatus", statusOf({ ...writes, allowAgentWrites: true }));
  await agents.click();
  await page.waitForTimeout(1_000);
  if (!(sent.get("sentry.setAgentWrites") ?? "").includes('"allowed":true'))
    throw new Error("the switch didn't send its new position");
  if (!(await agents.isChecked())) throw new Error("the switch went back");
  note("with event:write the switch sends setAgentWrites and stays on (recorded)");
  await agents.scrollIntoViewIfNeeded();
  await shot("sentry-agents-can-change-desktop-light");
  await button("Replace token…").click();
  await heading("Replace the Sentry token");
  if ((await dialog.getByLabel("Auth token").inputValue()) !== "")
    throw new Error("the saved token came back");
  await shot("sentry-replace-token-desktop-light");
  await page.keyboard.press("Escape");
  await visible(page.getByRole("button", { name: "Disconnect…" })).waitFor();

  // --- MCP servers (recorded) -----------------------------------------------------------------------
  await reopen("/settings/mcp-servers", "MCP servers");
  const row = visible(page.getByText(/^Sentry's own MCP server, run in the workspace/));
  await row.waitFor();
  await row.scrollIntoViewIfNeeded();
  note(`MCP servers: "${(await row.innerText()).replace(/\s+/g, " ")}"`);
  await shot("sentry-mcp-servers-desktop-light");

  // --- A project's Sentry projects, environment and switch (recorded) --------------------------------
  const link = { url: "https://sentry.northwind.example", organizationSlug: "northwind" };
  let saved = null;
  const answerMapping = () =>
    stubs.set(
      "sentry.projectMapping",
      saved === null
        ? { json: { connection: link, mapping: null } }
        : dated({ connection: link, mapping: saved }, "mapping.updatedAt"),
    );
  answerMapping();
  /** What the page is about to send, answered as the server would. */
  const saves = (part) => {
    const next = {
      projectId,
      sentryProjectSlugs: [],
      environment: null,
      runtimeHealthEnabled: true,
      updatedAt: "2026-12-27T00:00:00.000Z",
      ...saved,
      ...part,
    };
    stubs.set("sentry.saveProjectMapping", dated(next, "updatedAt"));
    saved = next;
    answerMapping();
  };
  await reopen(general, "General");
  const health = section.getByRole("switch", { name: "Runtime health on the Feature map" });
  await health.waitFor();
  if (!(await health.isDisabled())) throw new Error("health is open with no Sentry project");
  await section.getByText("Add project…", { exact: true }).click();
  await page.getByPlaceholder("Find a project").fill("checkout");
  await page.waitForTimeout(400);
  await shot("sentry-project-picker-desktop-light");
  for (const slugs of [["checkout-api"], ["checkout-api", "checkout-web"]]) {
    saves({ sentryProjectSlugs: slugs });
    await visible(page.getByRole("option", { name: slugs.at(-1) })).click();
    await section.getByRole("button", { name: `Remove ${slugs.at(-1)}` }).waitFor();
    await page.waitForTimeout(500);
  }
  if (!(sent.get("sentry.saveProjectMapping") ?? "").includes("checkout-web"))
    throw new Error("the second project was not sent");
  await page.keyboard.press("Escape");
  saves({ environment: "production" });
  await section.getByLabel("Environment").selectOption("production");
  await page.waitForTimeout(800);
  if (!(sent.get("sentry.saveProjectMapping") ?? "").includes('"environment":"production"'))
    throw new Error("the environment was not sent");
  if (!(await health.isChecked())) throw new Error("health is off once projects are chosen");
  note(
    "a project takes two Sentry projects and an environment, each sent as it is chosen (recorded)",
  );
  await section.scrollIntoViewIfNeeded();
  await bothThemes("sentry-project-desktop");
  await page.setViewportSize(PHONE);
  await health.scrollIntoViewIfNeeded();
  await noSideways("a project's General");
  await bothThemes("sentry-project-phone");
  await page.setViewportSize(DESKTOP);

  // --- Reads that fail (recorded) --------------------------------------------------------------------
  stubs.set("sentry.projects", { error: "Sentry didn't list its projects." });
  await reopen(general, "General");
  await section.getByText("Sentry didn't list its projects.").waitFor();
  await section.getByRole("button", { name: "Remove checkout-api" }).waitFor();
  await section.scrollIntoViewIfNeeded();
  note("when Sentry can't list projects the page says so and keeps the ones chosen (recorded)");
  await shot("sentry-project-list-failed-desktop-light");

  // --- A member (recorded role) ----------------------------------------------------------------------
  stubs.set("organization.current", {
    edit: (data) => ({ ...data, json: { ...data.json, role: "member" } }),
  });
  // Within the app: a page load would take the role from the server, past the recorded answer.
  await reopen(INTEGRATIONS, "Integrations");
  await visible(page.getByText(/^Connected to the Northwind organization on/)).waitFor();
  const changes = page.getByRole("button", {
    name: /^(Replace token|Disconnect|Connect Sentry)…$/,
  });
  if ((await changes.count()) > 0) throw new Error("a member sees a button that changes Sentry");
  if (!(await agents.isDisabled())) throw new Error("a member can turn the switch");
  note("a member reads the connection, with no button or switch that changes it (recorded role)");
  await agents.scrollIntoViewIfNeeded();
  await shot("sentry-member-desktop-light");
};
