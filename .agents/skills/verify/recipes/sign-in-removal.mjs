// A sign-in removal (SLNT-1644): signing out, a password change, revoking the other sign-ins. Every
// page, stream and frame of the account checks its own sign-in, and only those whose sign-in ended
// end: they go to a plain sign-in at once (never "You were removed from your organization."), and a
// frame minted by such a sign-in says its view ended. Run the embed CLI batch first, once per
// stack, so a session with the Service `web` exists:
//
//   pnpm verify drive cli --recipe .agents/skills/verify/recipes/embed-sessions.json
//   pnpm verify drive web --recipe sign-in-removal
//
// Each browser is a context of its own with a sign-in of its own, made on /login. Only the driver's
// page can be captured, so it takes a different part in each pass:
// 1. Revoking the other sign-ins: the page is the tool, framing one link minted by browser A and
//    one by browser B. A revokes its other sign-ins: B goes to sign-in, B's frame ends, A's frame
//    and A's page stay, and A's page still updates live.
// 2. A password change: the page is the browser that changes it. It stays on Profile, signed in
//    after a reload, and its other tab still updates live; browser B goes to sign-in; the old
//    password is refused there and the new one signs in; both frames end (A's was minted by the
//    sign-in the change replaced). The password is put back.
// 3. The same change seen by the second browser: the page is B, and goes to sign-in at once.
// 4. Signing out: the page is the browser that stays. Browser S signs out and lands on /login; the
//    page stays signed in and updates live; S's frame ends and the page's stays.
// 5. Throughout, a paired device (what `mend login` and a phone hold) answers: no sign-in removal
//    ends it. The stack's own inner CLI is signed in with a sign-in of its own (the first account's
//    sign-up), so pass 1 signs it out, as Better Auth's revoke always has: run CLI batches first.
// Each step throws when it does not see what it expects. The recipe puts the password and the
// session's label back, so it can run again.
import { createServer } from "node:http";

const DESKTOP = { width: 1280, height: 900 };
const REMOVED = "You were removed from your organization.";
const ENDED = "This view ended. Your tool can open it again.";
const TEMPORARY = "verify-temporary-password";

const TOOL_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>A tool</title>
<style>body{margin:0;font:14px system-ui;background:#e7e7e3;color:#222;display:flex;gap:12px;padding:12px}
figure{margin:0}figcaption{padding:4px 0}iframe{border:0;display:block;background:#fff}</style>
</head><body>
<figure><figcaption id="a-name">A</figcaption><iframe id="a" title="Mend A" width="420" height="720"></iframe></figure>
<figure><figcaption id="b-name">B</figcaption><iframe id="b" title="Mend B" width="420" height="720"></iframe></figure>
</body></html>`;

/** The tool's page on 127.0.0.1, another site than the stack's `localhost` tunnel. */
const serveTool = () =>
  new Promise((resolve) => {
    const server = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(TOOL_PAGE);
    });
    server.listen(0, "127.0.0.1", () => {
      resolve({ server, origin: `http://127.0.0.1:${server.address().port}` });
    });
  });

const pathOf = (on) => new URL(on.url()).pathname;

/** Where `on` came to rest: the home page may move on to another route as it opens. */
const settledPath = async (on) => {
  await on.waitForTimeout(1_500);
  return pathOf(on);
};

const hydrated = (on) =>
  on.waitForFunction(() => window["__TSR_ROUTER__"] !== undefined, null, { timeout: 90_000 });

/** Opens the tool's page in `on`, framing `a` and `b`, and waits for both to show the session. */
const frameBoth = async (on, tool, a, b) => {
  await on.setViewportSize({ width: 900, height: 800 });
  await on.goto(tool.origin);
  await on.evaluate(
    ([first, second, names]) => {
      document.getElementById("a").src = first;
      document.getElementById("b").src = second;
      document.getElementById("a-name").textContent = names[0];
      document.getElementById("b-name").textContent = names[1];
    },
    [a.url, b.url, [a.name, b.name]],
  );
  for (const id of ["a", "b"])
    await on.frameLocator(`#${id}`).getByText("Open in Mend").waitFor({ timeout: 90_000 });
};

const frameShowsSession = async (on, id) =>
  (await on.frameLocator(`#${id}`).getByText("Open in Mend").count()) > 0;

/** Changes the password in `on`'s Profile dialog: `current` and `next` type into its fields. */
const changeIn = async (on, current, next) => {
  const shown = () =>
    on.getByRole("dialog", { name: "Change password" }).filter({ visible: true }).first();
  await on.getByRole("button", { name: "Change password…" }).click();
  await shown().waitFor();
  await current(on.getByLabel("Current password"));
  await next(on.getByLabel("New password"));
  await on.getByRole("button", { name: "Change password", exact: true }).click();
  await shown().waitFor({ state: "hidden" });
};

export default async ({
  page,
  web,
  captureFrame,
  capture,
  note,
  typeSecret,
  registerSecret,
  account,
}) => {
  if (account === null) throw new Error("this recipe signs in on /login: run it with --account");
  const webOrigin = new URL(web).origin;
  const browser = page.context().browser();
  const expect = (holds, what) => {
    if (!holds) throw new Error(`not seen: ${what}`);
    note(`seen · ${what}`);
  };

  // Better Auth lets one address sign in 3 times in 10 seconds, and limits password changes alike:
  // each sign-in and each change waits out the window.
  let lastSignIn = 0;
  const outOfTheLimit = async () => {
    const wait = lastSignIn + 11_000 - Date.now();
    if (wait > 0) await page.waitForTimeout(wait);
    lastSignIn = Date.now();
  };
  /** Signs `on` in on /login with the account's password, or `password` when given. */
  const signIn = async (on, password = null) => {
    await outOfTheLimit();
    await on.goto(`${web}/login`);
    await on.getByRole("textbox", { name: "Email" }).fill(account.email);
    const field = on.getByLabel("Password", { exact: true });
    if (password === null) await account.typePassword(field);
    else await typeSecret(field, "temporary-password", password);
    await on.getByRole("button", { name: "Sign in", exact: true }).click();
    await on.waitForURL((url) => url.pathname !== "/login", { timeout: 30_000 });
    await hydrated(on);
  };
  const newBrowser = async (name) => {
    const context = await browser.newContext({ viewport: DESKTOP });
    const tab = await context.newPage();
    await signIn(tab);
    note(`browser ${name} signed in with a sign-in of its own`);
    return { context, tab };
  };

  // The session the CLI batch made.
  await page.setViewportSize(DESKTOP);
  await page.goto(`${web}/`);
  await hydrated(page);
  const sessionId = await page.evaluate(async () => {
    const trpc = window["__TSR_ROUTER__"].options.context.trpcClient;
    const services = await trpc.services.list.query({});
    return services.find((each) => each.service.name === "web")?.service.sessionId ?? null;
  });
  expect(sessionId !== null, "the session in embed-change with the Service web");

  /** Sets the session's label from `on`, through the app's own client. */
  const setLabel = (on, label) =>
    on.evaluate(
      async ([id, to]) => {
        const trpc = window["__TSR_ROUTER__"].options.context.trpcClient;
        await trpc.sessions.setLabel.mutate({ id, label: to });
      },
      [sessionId, label],
    );
  let labels = 0;
  /** `watch` shows a label `act` sets, with no reload: its event stream is live. */
  const updatesLive = async (watch, act, who) => {
    labels += 1;
    const label = `live check ${labels}`;
    const loads = await watch.evaluate(() => performance.getEntriesByType("navigation").length);
    await setLabel(act, label);
    await watch.getByText(label).first().waitFor({ timeout: 20_000 });
    const reloaded =
      (await watch.evaluate(() => performance.getEntriesByType("navigation").length)) !== loads;
    expect(!reloaded, `${who} shows a label set in another tab (${label}) with no reload`);
  };

  /** Mints a link for the tool from `on`'s own sign-in. */
  let minted = 0;
  const mint = async (on, toolOrigin) => {
    const answer = await on.request.post(`${web}/api/sessions/${sessionId}/embed-links`, {
      data: { frameOrigin: toolOrigin, client: "bb" },
      headers: { origin: webOrigin },
    });
    if (!answer.ok()) throw new Error(`mint answered ${answer.status()}`);
    const { url } = await answer.json();
    minted += 1;
    await registerSecret(`embed-link-${minted}`, new URL(url).hash.slice(1));
    return url;
  };
  const frameEnded = (on, id, within = 10_000) =>
    on
      .frameLocator(`#${id}`)
      .getByText(ENDED)
      .waitFor({ timeout: within })
      .then(() => true)
      .catch(() => false);
  /** `on` was sent to a plain sign-in: /login, and no removed banner. */
  const sentToSignIn = async (on, who) => {
    const started = Date.now();
    await on.waitForURL((url) => url.pathname === "/login", { timeout: 15_000 });
    await on
      .getByRole("heading", { name: "Sign in", exact: true })
      .filter({ visible: true })
      .first()
      .waitFor();
    const banner = await on.getByText(REMOVED).count();
    expect(
      banner === 0,
      `${who} went to a plain sign-in in ${Date.now() - started} ms, no "${REMOVED}"`,
    );
  };
  /** `on` is where it was and signed in, `ms` after the removal: no walk to sign-in. */
  const stays = async (on, path, who, ms = 3_000) => {
    await on.waitForTimeout(ms);
    expect(pathOf(on) === path, `${who} is still on ${path} ${ms} ms later`);
    expect((await on.getByText(REMOVED).count()) === 0, `${who} shows no "${REMOVED}"`);
  };
  // A paired device, as `mend login` makes one: its token is not a sign-in.
  const paired = await page.request.post(`${web}/api/me/devices`, {
    data: { name: "verify sign-in removal", platform: "other" },
    headers: { origin: webOrigin },
  });
  if (!paired.ok()) throw new Error(`pairing a device answered ${paired.status()}`);
  const device = await paired.json();
  await registerSecret("paired-device-token", device.token);
  // From a browser context with no cookie: only the device's token can answer.
  const bare = await browser.newContext();
  /** Whether the paired device's token still reads Mend's API. */
  const deviceAnswers = async () =>
    (
      await bare.request.get(`${web}/api/me/devices`, {
        headers: { authorization: `Bearer ${device.token}` },
      })
    ).status();
  expect((await deviceAnswers()) === 200, "a paired device reads Mend's API (200)");
  const tool = await serveTool();
  const opened = [];
  const own = async (name) => {
    const made = await newBrowser(name);
    opened.push(made.context);
    return made;
  };

  try {
    // --- 1. Revoking the other sign-ins: the page is the tool ------------------------------------
    const a = await own("A");
    const b = await own("B");
    // The session's own page: its sidebar lists the session by its label.
    await a.tab.goto(`${web}/sessions/${sessionId}`);
    await b.tab.goto(`${web}/sessions/${sessionId}`);
    await Promise.all([hydrated(a.tab), hydrated(b.tab)]);
    const aWhere = await settledPath(a.tab);
    await frameBoth(
      page,
      tool,
      { url: await mint(a.tab, tool.origin), name: "Minted by browser A" },
      { url: await mint(b.tab, tool.origin), name: "Minted by browser B" },
    );
    await captureFrame("revoke-before-a", "#a");
    await captureFrame("revoke-before-b", "#b");
    const revoked = await a.tab.evaluate(async () => {
      const answer = await fetch("/api/auth/revoke-other-sessions", {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      return answer.status;
    });
    expect(revoked === 200, "browser A revoked its other sign-ins (200)");
    await sentToSignIn(b.tab, "browser B");
    expect(await frameEnded(page, "b"), `the frame B minted says "${ENDED}"`);
    await stays(a.tab, aWhere, "browser A");
    expect(await frameShowsSession(page, "a"), "the frame A minted still shows the session");
    await captureFrame("revoke-after-a", "#a");
    await captureFrame("revoke-after-b", "#b");
    const aOther = await a.context.newPage();
    await aOther.goto(`${web}/`);
    await hydrated(aOther);
    await updatesLive(a.tab, aOther, "browser A");
    await aOther.close();

    // --- 2. A password change: the page is the browser that changes it ---------------------------
    await signIn(page);
    note("the page signed in again, as the browser that changes the password");
    await signIn(b.tab);
    const otherTab = await page.context().newPage();
    await otherTab.goto(`${web}/sessions/${sessionId}`);
    await hydrated(otherTab);
    const otherWhere = await settledPath(otherTab);
    const toolTab = await a.context.newPage();
    await frameBoth(
      toolTab,
      tool,
      { url: await mint(page, tool.origin), name: "Minted by this browser" },
      { url: await mint(b.tab, tool.origin), name: "Minted by browser B" },
    );
    await b.tab.goto(`${web}/`);
    await hydrated(b.tab);
    await page.setViewportSize(DESKTOP);
    await page.goto(`${web}/settings/profile`);
    await hydrated(page);
    await page
      .getByRole("heading", { name: "Profile", exact: true })
      .filter({ visible: true })
      .first()
      .waitFor();
    await outOfTheLimit();
    await changeIn(
      page,
      (field) => account.typePassword(field),
      (field) => typeSecret(field, "temporary-password", TEMPORARY),
    );
    note("this browser changed the password; the dialog closed");
    await sentToSignIn(b.tab, "browser B");
    await stays(page, "/settings/profile", "this browser");
    await capture("password-changed-this-browser");
    expect(await frameEnded(toolTab, "b"), `the frame B minted says "${ENDED}"`);
    expect(
      await frameEnded(toolTab, "a"),
      `the frame this browser minted before the change says "${ENDED}" (its sign-in was replaced)`,
    );
    expect(pathOf(otherTab) === otherWhere, `this browser's other tab is still on ${otherWhere}`);
    await updatesLive(otherTab, page, "this browser's other tab, its stream opened again");
    await page.reload();
    await hydrated(page);
    await page
      .getByRole("heading", { name: "Profile", exact: true })
      .filter({ visible: true })
      .first()
      .waitFor();
    expect(pathOf(page) === "/settings/profile", "this browser is still signed in after a reload");
    await capture("password-changed-after-reload");
    // Browser B, on the sign-in page it was sent to: the old password is refused, the new one works.
    await outOfTheLimit();
    await b.tab.getByRole("textbox", { name: "Email" }).fill(account.email);
    await account.typePassword(b.tab.getByLabel("Password", { exact: true }));
    await b.tab.getByRole("button", { name: "Sign in", exact: true }).click();
    await b.tab.waitForTimeout(2_000);
    expect(pathOf(b.tab) === "/login", "browser B: the old password is refused");
    await signIn(b.tab, TEMPORARY);
    expect(pathOf(b.tab) !== "/login", "browser B: the new password signs in");
    await toolTab.close();
    // Put the password back (this signs browser B out again).
    await outOfTheLimit();
    await changeIn(
      page,
      (field) => typeSecret(field, "temporary-password", TEMPORARY),
      (field) => account.typePassword(field),
    );
    note("password put back");
    await otherTab.close();

    // --- 3. The same change, seen by the second browser: the page is B --------------------------
    const c = await own("C");
    await page.goto(`${web}/`);
    await hydrated(page);
    await capture("second-browser-before");
    await c.tab.goto(`${web}/settings/profile`);
    await hydrated(c.tab);
    await outOfTheLimit();
    await changeIn(
      c.tab,
      (field) => account.typePassword(field),
      (field) => typeSecret(field, "temporary-password", TEMPORARY),
    );
    note("browser C changed the password");
    await sentToSignIn(page, "this browser (the second one)");
    await capture("second-browser-sent-to-sign-in");
    await stays(c.tab, "/settings/profile", "browser C");
    await outOfTheLimit();
    await changeIn(
      c.tab,
      (field) => typeSecret(field, "temporary-password", TEMPORARY),
      (field) => account.typePassword(field),
    );
    note("password put back from browser C");
    await signIn(page);

    // --- 4. Signing out: the page is the browser that stays --------------------------------------
    const s = await own("S");
    await page.goto(`${web}/sessions/${sessionId}`);
    await hydrated(page);
    const pageWhere = await settledPath(page);
    const sTool = await s.context.newPage();
    await frameBoth(
      sTool,
      tool,
      { url: await mint(page, tool.origin), name: "Minted by this browser" },
      { url: await mint(s.tab, tool.origin), name: "Minted by browser S" },
    );
    await s.tab.goto(`${web}/settings/profile`);
    await hydrated(s.tab);
    await s.tab.getByRole("button", { name: "Sign out", exact: true }).click();
    await s.tab.waitForURL((url) => url.pathname === "/login", { timeout: 15_000 });
    expect(
      (await s.tab.getByText(REMOVED).count()) === 0,
      `browser S signed out to /login, no "${REMOVED}"`,
    );
    expect(await frameEnded(sTool, "b"), `the frame S minted says "${ENDED}"`);
    await stays(page, pageWhere, "this browser");
    expect(
      await frameShowsSession(sTool, "a"),
      "the frame this browser minted still shows the session",
    );
    const pageOther = await page.context().newPage();
    await pageOther.goto(`${web}/`);
    await hydrated(pageOther);
    await updatesLive(page, pageOther, "this browser");
    await pageOther.close();
    await capture("other-browser-after-sign-out");
    const after = await deviceAnswers();
    expect(after === 200, `after every removal above, the paired device still answers (${after})`);
  } finally {
    await page.request
      .delete(`${web}/api/me/devices/${device.device.id}`, { headers: { origin: webOrigin } })
      .catch(() => undefined);
    await bare.close().catch(() => undefined);
    await setLabel(page, null).catch(() => undefined);
    for (const context of opened) await context.close().catch(() => undefined);
    tool.server.close();
  }
};
