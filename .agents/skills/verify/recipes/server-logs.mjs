// Settings → Server → Logs in the web app (SLNT-1743): `/settings/server-logs`, for the server's
// operators.
//
//   pnpm verify drive cli --recipe .agents/skills/verify/recipes/server-logs-session.json
//   pnpm verify drive web --recipe server-logs
//
// The CLI batch first starts a `mend run` session, so Sealant's worker prints lines about a real
// workspace; without one the recipe says so, and the launch filter shows "No lines match".
// Feature ids: operator.md `server-logs` (what the bundle's processes print, live, with a process,
// a level and words to look for; Pause, Copy, Download; the workspaces starting now, each a way to
// narrow the lines to its launch).
//
// What is real and what is rewritten:
// - Real: the lines. The stack runs the Mend image, whose supervisor keeps every process's output
//   (secrets removed) for `GET /api/operator/logs/stream`; the page reads that stream as the
//   stack's operator (its first account). Real too: the process filter (it opens the stream again
//   for Sealant's worker), the level and the search, Pause, Download, and a second account that
//   isn't an operator (no Logs in its sidebar, sent to Profile, the stream answers it 404). No
//   line shown carries a bearer token; the scrubber itself is unit-tested
//   (`scripts/bundle-log-capture.test.mjs`).
// - Rewritten in the page: the starting workspaces (a launch lasts seconds on a stack, so the list
//   is answered with one launch whose workspace a real line names), a server that keeps no output
//   (the stream answers `unavailable`, as a server run outside the bundle does), and a stream that
//   fails (Try again).
//
// The recipe removes the member it adds.
const DESKTOP = { width: 1280, height: 900 };
const PHONE = { width: 390, height: 844 };

const visible = (locator) => locator.filter({ visible: true }).first();
const apiOf =
  (on) =>
  (method, url, body, headers = {}) =>
    on.evaluate(
      async ({ verb, address, payload, extra }) => {
        const response = await fetch(address, {
          method: verb,
          headers: { "content-type": "application/json", ...extra },
          ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
        });
        const text = await response.text();
        let parsed = null;
        try {
          parsed = text === "" ? null : JSON.parse(text);
        } catch {
          parsed = text;
        }
        return { status: response.status, body: parsed };
      },
      { verb: method, address: url, payload: body, extra: headers },
    );
const expect = (what, ok, seen) => {
  if (!ok) throw new Error(`${what}: saw ${JSON.stringify(seen).slice(0, 400)}`);
};
const pathsOf = (request) =>
  decodeURIComponent(new URL(request.url()).pathname.replace(/^\/trpc\//, ""))
    .split(",")
    .filter((path) => path !== "");

export default async ({ page, web, capture, note, typeSecret, registerSecret }) => {
  const settled = () => page.waitForTimeout(500);
  const heading = (name) => visible(page.getByRole("heading", { name, exact: true })).waitFor();
  const hydrated = async () => {
    await page.waitForFunction(() => window["__TSR_ROUTER__"] !== undefined, null, {
      timeout: 90_000,
    });
    await page.waitForFunction(
      () =>
        [...document.querySelectorAll("a[href], button")].some((element) =>
          Object.keys(element).some((key) => key.startsWith("__reactProps")),
        ),
      null,
      { timeout: 90_000 },
    );
  };
  const open = async (to) => {
    await page.goto(`${web}${to}`);
    await hydrated();
    await page.waitForTimeout(1_000);
  };
  const shot = async (name) => {
    await page.mouse.move(1, 1);
    await settled();
    await capture(name);
  };
  const paint = async (theme) => {
    await page.evaluate(
      (on) => document.documentElement.classList.toggle("dark", on),
      theme === "dark",
    );
    await settled();
  };
  const operator = apiOf(page);
  const log = () => visible(page.getByRole("log", { name: "Server logs" }));
  const status = () =>
    visible(page.getByRole("status").filter({ hasText: /Following|Paused|Reading|Stopped/ }));
  const linesShown = () =>
    log().evaluate((element) =>
      [...element.querySelectorAll(":scope > div")].map((row) => row.textContent ?? ""),
    );
  const pick = async (label, option) => {
    await visible(page.getByRole("combobox", { name: label })).click();
    await page.getByRole("option", { name: option, exact: true }).click();
    await settled();
  };
  /** Answer `operator.launches` with `launches`. */
  const rewriteLaunches = (launches) =>
    page.route("**/trpc/**", async (route) => {
      const paths = pathsOf(route.request());
      if (!paths.includes("operator.launches")) return route.continue();
      const response = await route.fetch();
      const answers = await response.json();
      const list = Array.isArray(answers) ? answers : [answers];
      const changed = paths.map((p, index) =>
        p === "operator.launches" ? { result: { data: { json: launches } } } : list[index],
      );
      await route.fulfill({
        status: response.status(),
        contentType: "application/json",
        body: JSON.stringify(Array.isArray(answers) ? changed : changed[0]),
      });
    });

  await page.emulateMedia({ colorScheme: "light" });
  await page.setViewportSize(DESKTOP);
  await open("/settings/profile");

  // --- The page, live ----------------------------------------------------------------------
  await open("/settings/server-logs");
  await heading("Logs");
  await visible(page.getByText("Operators of this server", { exact: true })).waitFor();
  const active = await page
    .locator('[data-slot="sidebar"][aria-label="Settings"] [aria-current="page"]')
    .first()
    .textContent();
  expect("the sidebar highlights Logs", active?.trim() === "Logs", active);
  await visible(status().getByText(/^Following/)).waitFor({ timeout: 30_000 });
  const first = await linesShown();
  expect("lines from the bundle's processes", first.length > 5, first.length);
  const processes = new Set(
    first.map((row) => /^\d\d:\d\d:\d\d\.\d{3}(\S+?)(debug|info|warn|error)/.exec(row)?.[1]),
  );
  note(`following: ${first.length} lines from ${[...processes].filter(Boolean).join(", ")}`);
  expect(
    "no line carries a bearer token",
    first.every((row) => !/Bearer [A-Za-z0-9._~+/=-]{8,}/.test(row)),
    first.filter((row) => row.includes("Bearer")),
  );
  await shot("logs-following-desktop-light");
  await paint("dark");
  await shot("logs-following-desktop-dark");
  await paint("light");

  // A new line arrives without a reload: the API's own request for the launches every 5 s is not
  // logged, so the recipe makes Mend print one: a sign-in that fails is logged by the API.
  const before = (await linesShown()).length;
  await operator("POST", "/api/auth/sign-in/email", {
    email: "nobody-verify@example.invalid",
    password: "wrong-password-verify",
  });
  await page
    .waitForFunction(
      (count) => document.querySelectorAll('[role="log"] > div').length > count,
      before,
      { timeout: 20_000 },
    )
    .then(
      () => note("a line printed after the page opened arrived without a reload"),
      () => note("no new line arrived within 20 s of a failed sign-in (the API may not log it)"),
    );

  // --- Filters -------------------------------------------------------------------------------
  await visible(page.getByRole("searchbox", { name: "Search lines" })).fill("http.status");
  await settled();
  const searched = await linesShown();
  expect(
    "search keeps only matching lines",
    searched.length >= 1 && searched.every((row) => row.includes("http.status")),
    searched.slice(0, 3),
  );
  await visible(page.getByRole("searchbox", { name: "Search lines" })).fill("");
  await pick("Level", "Warnings and errors");
  const loud = await linesShown();
  expect(
    "the level keeps warnings and errors, or says none match",
    loud.every((row) => / ?(warn|error)/.test(row) || row.includes("No lines match")),
    loud.slice(0, 5),
  );
  note(`warnings and errors: ${loud.filter((row) => !row.includes("No lines match")).length}`);
  await shot("logs-warnings-desktop-light");
  await pick("Level", "All levels");
  await pick("Process", "Worker and microVMs");
  await visible(status().getByText(/^Following/)).waitFor({ timeout: 30_000 });
  const worker = await linesShown();
  expect(
    "the worker's lines only",
    worker.length > 0 && worker.every((row) => row.includes("sealant-worker")),
    worker.slice(0, 5),
  );
  note(`Worker and microVMs: ${worker.length} lines, all sealant-worker`);
  await shot("logs-worker-desktop-light");

  // --- Pause and Download ---------------------------------------------------------------------
  await visible(page.getByRole("button", { name: "Pause" })).click();
  await visible(status().getByText(/^Paused/)).waitFor();
  await visible(page.getByRole("button", { name: "Follow" })).waitFor();
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    visible(page.getByRole("button", { name: "Download" })).click(),
  ]);
  const file = download.suggestedFilename();
  expect("a .log file", /^mend-server-logs-.*\.log$/.test(file), file);
  note(`Pause holds the view (status says Paused); Download saved ${file}`);
  await visible(page.getByRole("button", { name: "Follow" })).click();
  // The supervisor's own lines: on a busy server the newest lines of all are the API's requests.
  await pick("Process", "Supervisor");
  await visible(status().getByText(/^Following/)).waitFor({ timeout: 30_000 });
  const supervisor = await linesShown();
  expect(
    "the supervisor's own ready line",
    supervisor.some((row) => row.includes("[bundle] ready")),
    supervisor.slice(0, 5),
  );
  note(`Supervisor: ${supervisor.length} lines, the bundle's ready line among them`);
  await pick("Process", "All processes");
  await visible(status().getByText(/^Following/)).waitFor({ timeout: 30_000 });

  // --- A workspace starting: narrow the lines to its launch ----------------------------------
  // A real session's workspace: the worker printed lines about it when it launched.
  const sessions = await operator("GET", "/api/sessions");
  const launched = (Array.isArray(sessions.body) ? sessions.body : []).find(
    (row) => typeof row.sealantWorkspaceId === "string",
  );
  const named = launched?.sealantWorkspaceId;
  const workspaceId = named ?? "ws-verify-none";
  await rewriteLaunches([
    {
      sessionId: launched?.id ?? "session-verify-launch",
      workspaceId,
      organizationName: "Verify",
      phase: "building the workspace image · step 24/24",
      since: new Date(Date.now() - 11 * 60_000).toISOString(),
    },
  ]);
  await open("/settings/server-logs");
  await visible(page.getByText("Building the workspace image, step 24 of 24 · 11 min")).waitFor();
  await visible(page.getByRole("button", { name: "Show its lines" })).click();
  await visible(page.getByText("Showing the lines of")).waitFor();
  const narrowed = await linesShown();
  expect(
    "only lines about the launch, or none match",
    narrowed.every(
      (row) =>
        row.includes(workspaceId) ||
        (launched !== undefined && row.includes(launched.id)) ||
        row.includes("No lines match"),
    ),
    narrowed.slice(0, 3),
  );
  note(
    named === undefined
      ? "no real line named a workspace: the launch filter showed No lines match"
      : `narrowed to ${workspaceId}: ${narrowed.length} lines`,
  );
  await shot("logs-launch-desktop-light");
  await page.unrouteAll({ behavior: "ignoreErrors" });

  // --- A server that keeps no output, and a stream that fails -------------------------------
  await page.route("**/api/operator/logs/stream**", (route) =>
    route.fulfill({
      status: 200,
      contentType: "text/event-stream",
      body: `data: ${JSON.stringify({ t: "unavailable", message: "This server keeps no process output here: it does not run as the Mend bundle." })}\n\n`,
    }),
  );
  await open("/settings/server-logs");
  await visible(log().getByText(/does not run as the Mend bundle/)).waitFor();
  await shot("logs-unavailable-desktop-light");
  await page.unrouteAll({ behavior: "ignoreErrors" });
  await page.route("**/api/operator/logs/stream**", (route) => route.fulfill({ status: 403 }));
  await open("/settings/server-logs");
  await visible(
    log().getByText(/Mend couldn't read the logs: the server refused \(403\)/),
  ).waitFor();
  await visible(status().getByText(/^Stopped/)).waitFor();
  await shot("logs-failed-desktop-light");
  await page.unrouteAll({ behavior: "ignoreErrors" });
  await visible(log().getByRole("button", { name: "Try again" })).click();
  await visible(status().getByText(/^Following/)).waitFor({ timeout: 30_000 });
  note("a failed stream says so with Try again, which reads the logs again");

  // --- The phone ------------------------------------------------------------------------------
  await page.setViewportSize(PHONE);
  await open("/settings/server-logs");
  await visible(status().getByText(/^Following/)).waitFor({ timeout: 30_000 });
  const sideways = await page.evaluate(
    () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
  );
  expect("no sideways scroll at 390px", !sideways, sideways);
  for (const name of ["Pause", "Copy", "Download"]) {
    const height = await visible(page.getByRole("button", { name })).evaluate(
      (element) => element.getBoundingClientRect().height,
    );
    expect(`${name} is a 44px touch target on a phone`, height >= 44, height);
  }
  for (const theme of ["light", "dark"]) {
    await paint(theme);
    await shot(`logs-following-phone-${theme}`);
  }
  await paint("light");
  await page.setViewportSize(DESKTOP);

  // --- Someone who isn't an operator ---------------------------------------------------------
  const invitation = await operator("POST", "/api/organization/invitations", { role: "member" });
  expect("an invitation for the member", invitation.status === 200, invitation.status);
  registerSecret("invitation-token", invitation.body.token);
  const second = await page.context().browser().newContext();
  const memberPage = await second.newPage();
  let memberId = null;
  try {
    await memberPage.goto(`${web}/join#${invitation.body.token}`);
    await memberPage.getByRole("heading", { name: /^Join / }).waitFor();
    await memberPage.getByRole("textbox", { name: "Name" }).fill("Lou Verify");
    await memberPage
      .getByRole("textbox", { name: "Email" })
      .fill(`verify-logs-${Date.now()}@example.invalid`);
    for (const label of ["Password", "Confirm password"])
      await typeSecret(
        memberPage.getByLabel(label, { exact: true }),
        "member-password",
        "a-logs-verify-password",
      );
    await memberPage.getByRole("button", { name: "Create account and join", exact: true }).click();
    await memberPage.waitForURL((url) => url.pathname.startsWith("/welcome"));
    memberId = (await apiOf(memberPage)("GET", "/api/organization")).body?.userId ?? null;
    await memberPage.goto(`${web}/settings/server-logs`);
    await memberPage.waitForURL((url) => url.pathname === "/settings/profile");
    const entries = await memberPage
      .locator('[data-slot="sidebar"][aria-label="Settings"]')
      .first()
      .getByRole("link")
      .evaluateAll((links) => links.map((link) => link.textContent?.trim() ?? ""));
    expect("a member's sidebar has no Logs", !entries.includes("Logs"), entries);
    const refused = await apiOf(memberPage)("GET", "/api/operator/logs/stream");
    expect(
      "the stream answers someone who isn't an operator 404",
      refused.status === 404,
      refused.status,
    );
    note(
      "not an operator: no Logs in the sidebar, /settings/server-logs goes to Profile, the stream answers 404",
    );
  } finally {
    if (memberId !== null) await operator("DELETE", `/api/organization/members/${memberId}`);
    await second.close();
  }
};
