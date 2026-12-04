// A conversation's stream carrying on after it stops (SLNT-1467): the flow
// `start-session.new-web-stream-recovers`. Run it as the verify skill's section 9 says, on a check
// VM under your own hold, with MEND_VERIFY_BOX_SSH and MEND_VERIFY_OUTER_URL exported:
//
//   pnpm verify drive web --box --recipe stream-recovers-box
//
// The drive signs in as the box's checker account. The recipe starts one Codex session in
// verify-fixture from the New session composer and warms it with a one-word turn. Turn 2 asks for
// a long reply and takes the browser offline for 20 seconds mid-reply. On Settings > Devices, an
// access key is made from a second browser while this tab is offline, and looked for once it is
// back online, then revoked; the key's secret is never kept. Turn 3 asks for another long reply
// and restarts Mend on the box (`mend server restart` over MEND_VERIFY_BOX_SSH) as soon as its
// first words show, then looks for the reply carrying on in the same tab. A second tab of the same
// browser is then opened and only noted (SLNT-1509); a new browser context reads both replies, and
// the recipe says whether they match. It stops the session through the API at its end, and when
// it stops early too.
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);
const DESKTOP = { width: 1280, height: 900 };
const TURN_MS = 600_000;
const LONG = (topic) =>
  `Without running any commands or reading any files, write a reply of about 800 words explaining ${topic}. Use three headings, a bulleted list of five items, one fenced TypeScript code block of about 15 lines, and finish with a short paragraph.`;

/** The one of a locator's matches a person sees: the desktop and phone layouts are both in the page. */
const visible = (locator) => locator.filter({ visible: true }).first();

/** The text of turn `ordinal`'s reply, as the page shows it now. */
const replyText = (page, ordinal) =>
  page.evaluate((header) => {
    for (const each of document.querySelectorAll('[data-slot="message-header"]')) {
      if (each.getClientRects().length === 0) continue;
      if (each.textContent?.startsWith(header))
        return each.closest('[data-slot="message-content"]')?.textContent ?? "";
    }
    return "";
  }, `Codex · turn ${ordinal}`);

/** Waits until turn `ordinal`'s reply is longer than `chars`; how long that took, or null. */
const grewPast = async (page, ordinal, chars, withinMs) => {
  const from = Date.now();
  while (Date.now() - from < withinMs) {
    if ((await replyText(page, ordinal)).length > chars) return Date.now() - from;
    await page.waitForTimeout(250);
  }
  return null;
};

const sshArgs = () => {
  const value = process.env.MEND_VERIFY_BOX_SSH;
  if (value === undefined || value.trim() === "") throw new Error("export MEND_VERIFY_BOX_SSH");
  return value.trim().split(/\s+/);
};

const normalized = (text) => text.replace(/\s+/g, " ").trim();

/** Whether a reply reads the same in the tab that lived through the stop and in a new one. */
const compare = (label, held, read) =>
  held === read
    ? `${label}: the same ${held.length} characters in both tabs`
    : `${label}: differs (open tab ${held.length} characters, new tab ${read.length}); first difference at ${[...held].findIndex((each, at) => each !== read[at])}`;

export default async ({ page, web, capture, note }) => {
  const context = page.context();
  const field = () => visible(page.getByRole("textbox", { name: "Message Codex" }));
  const stopTurn = () => visible(page.getByRole("button", { name: "Stop turn" }));
  const turnOver = () => stopTurn().waitFor({ state: "hidden", timeout: TURN_MS });
  // Sends `words` as the next turn once the composer takes them. A page Mend's web server drew
  // shows the field and a Send that is off before its script runs, and words typed then never reach
  // the page: it reads empty once the script starts, and Enter sends nothing (SLNT-1488). So the
  // words go in, and Enter goes only once Send turns on for them; until then they go in again.
  const send = async (words) => {
    const button = visible(page.getByRole("button", { name: "Send" }));
    await field().waitFor({ timeout: 60_000 });
    await button.waitFor({ timeout: 60_000 });
    const from = Date.now();
    for (;;) {
      await field().fill("");
      await field().fill(words);
      const on = Date.now();
      while (Date.now() - on < 2_000 && !(await button.isEnabled())) await page.waitForTimeout(100);
      if (await button.isEnabled()) break;
      if (Date.now() - from > 60_000) throw new Error("Send never turned on for the typed words");
    }
    await page.keyboard.press("Enter");
  };

  await page.setViewportSize(DESKTOP);
  await page.goto(`${web}/`);
  await visible(page.getByRole("heading", { name: "New session", exact: true })).waitFor();
  await page.waitForFunction(() =>
    [...document.querySelectorAll("button")].some((button) =>
      Object.keys(button).some((key) => key.startsWith("__reactProps")),
    ),
  );
  const pick = (name) => visible(page.getByRole("button", { name }));
  await pick(/^Project: /).click();
  await page.getByPlaceholder("Find a project").fill("verify-fixture");
  await page
    .getByRole("option", { name: /^verify-fixture/ })
    .first()
    .click();
  await pick(/^Agent and model: /).click();
  await page.getByRole("menuitemradio", { name: /^Codex/ }).click();
  await page.keyboard.press("Escape").catch(() => undefined);
  await visible(page.getByRole("textbox", { name: "Task" })).fill(
    "Reply with the single word ready.",
  );
  await visible(page.getByRole("button", { name: "Start session" })).click();
  await page.waitForURL(/\/sessions\/[0-9a-f-]+$/, { timeout: 120_000 });
  const sessionUrl = page.url();
  const id = new URL(sessionUrl).pathname.split("/").at(-1);
  note(`started session ${id}; the recipe stops it at its end`);
  try {
    await visible(page.getByText("Codex · turn 1", { exact: true })).waitFor({ timeout: TURN_MS });
    await field().waitFor({ timeout: TURN_MS });
    await stopTurn()
      .waitFor({ timeout: 60_000 })
      .catch(() => undefined);
    await turnOver();
    await page.waitForTimeout(1_000);

    // Turn 2: the browser goes offline for 20 seconds while the reply streams.
    await send(LONG("how a consistent hash ring spreads keys across servers"));
    await stopTurn().waitFor({ timeout: TURN_MS });
    await grewPast(page, 2, 0, TURN_MS);
    await context.setOffline(true);
    const atOffline = (await replyText(page, 2)).length;
    await page.waitForTimeout(20_000);
    await capture("turn2-offline");
    const atOnline = (await replyText(page, 2)).length;
    await context.setOffline(false);
    const resumed = await grewPast(page, 2, atOnline, 120_000);
    note(
      `turn 2: ${atOffline} characters as the browser went offline, ${atOnline} after 20s offline; ${resumed === null ? "no growth within 120s of coming back online" : `grew again ${resumed}ms after coming back online`}`,
    );
    await capture("turn2-back-online");
    await turnOver();
    await page.waitForTimeout(3_000);
    await capture("turn2-finished");
    const turn2 = normalized(await replyText(page, 2));

    // Settings > Devices: an access key made in another browser while this tab is offline shows
    // once it is back online.
    await page.goto(`${web}/settings/devices`);
    await visible(page.getByRole("list", { name: "Access keys" }))
      .waitFor({ timeout: 30_000 })
      .catch(() => undefined);
    await page.waitForTimeout(2_000);
    const other = await context
      .browser()
      .newContext({ storageState: await context.storageState() });
    const elsewhere = await other.newPage();
    await elsewhere.goto(`${web}/settings`);
    const keyName = `w33-check-${Date.now().toString(36)}`;
    await context.setOffline(true);
    // Only the id is kept: the answer's secret is dropped in the page.
    const keyId = await elsewhere.evaluate(async (name) => {
      const answer = await fetch("/api/me/access-keys", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name, expiresInDays: 30 }),
      });
      const body = await answer.json();
      return answer.ok ? String(body.key.id) : `refused ${answer.status}`;
    }, keyName);
    note(`made access key ${keyName} in a second browser while this tab was offline: ${keyId}`);
    await page.waitForTimeout(5_000);
    await context.setOffline(false);
    const from = Date.now();
    const shown = await visible(page.getByText(keyName))
      .waitFor({ timeout: 60_000 })
      .then(
        () => Date.now() - from,
        () => null,
      );
    note(
      shown === null
        ? `access key ${keyName} did not show within 60s of the tab coming back online`
        : `access key ${keyName} showed ${shown}ms after the tab came back online, with no reload`,
    );
    await capture("devices-key-made-while-offline");
    const revoked = await elsewhere.evaluate(
      async (key) =>
        (await fetch(`/api/me/access-keys/${encodeURIComponent(key)}`, { method: "DELETE" }))
          .status,
      keyId,
    );
    note(`revoking access key ${keyId}: status ${revoked}`);
    await other.close();

    // Turn 3: Mend restarts as soon as the reply's first words show.
    await page.goto(sessionUrl);
    await send(LONG("how a write-ahead log keeps a database consistent"));
    await stopTurn().waitFor({ timeout: TURN_MS });
    await grewPast(page, 3, 0, TURN_MS);
    await capture("turn3-streaming-before-restart");
    const atRestart = (await replyText(page, 3)).length;
    const restartFrom = Date.now();
    const restarted = await run("ssh", [...sshArgs(), "mend server restart"], {
      timeout: 300_000,
    }).then(
      () => "exit 0",
      (error) => `failed: ${String(error.message).split("\n")[0]}`,
    );
    const restartMs = Date.now() - restartFrom;
    const atReady = (await replyText(page, 3)).length;
    note(
      `mend server restart on the box: ${restarted}, took ${restartMs}ms; the reply had ${atRestart} characters when it began and ${atReady} once it returned, with no reload`,
    );
    await capture("turn3-after-restart-returned");
    const carried = await grewPast(page, 3, atReady, 180_000);
    note(
      carried === null
        ? `turn 3's reply did not grow within 180s of Mend answering again`
        : `turn 3's reply grew again ${carried}ms after Mend answered again, in the same tab`,
    );
    await stopTurn()
      .waitFor({ state: "hidden", timeout: 180_000 })
      .catch(() => note("turn 3 still showed Stop turn 180s later"));
    await page.waitForTimeout(3_000);
    await capture("turn3-finished");
    const turn3 = normalized(await replyText(page, 3));

    // A second tab of this browser, read and noted only: on 4 Dec one never drew turn 3 in 60 s,
    // while a fresh browser drew it in 5 s (SLNT-1509). Two probes on a copy over plain HTTP/1.1
    // did not see it again; this keeps watch on it without the comparison depending on it.
    const sibling = await context.newPage();
    await sibling.setViewportSize(DESKTOP);
    const siblingFrom = Date.now();
    await sibling.goto(sessionUrl);
    const siblingDrew = await visible(sibling.getByText("Codex · turn 3", { exact: true }))
      .waitFor({ timeout: 20_000 })
      .then(
        () => `drew turn 3 ${Date.now() - siblingFrom}ms after it opened the session`,
        () => "had not drawn turn 3 20s after it opened the session (SLNT-1509)",
      );
    note(`a second tab of this browser ${siblingDrew}`);
    await sibling.close();

    // A new browser reads both replies from Mend: they match what the tab that lived through it
    // shows. It is a context of its own, so it shares no connection with the first tab.
    const reader = await context
      .browser()
      .newContext({ storageState: await context.storageState(), viewport: DESKTOP });
    try {
      const fresh = await reader.newPage();
      await fresh.goto(sessionUrl);
      await visible(fresh.getByText("Codex · turn 3", { exact: true })).waitFor({
        timeout: 60_000,
      });
      await fresh.waitForTimeout(3_000);
      note(compare("turn 2", turn2, normalized(await replyText(fresh, 2))));
      note(compare("turn 3", turn3, normalized(await replyText(fresh, 3))));
    } finally {
      await reader.close();
    }
    // The same session reopened in this tab, for the screenshot (a capture is of this tab).
    await page.goto(sessionUrl);
    await visible(page.getByText("Codex · turn 3", { exact: true })).waitFor({ timeout: 60_000 });
    await page.waitForTimeout(2_000);
    await capture("reopened-both-replies");
  } finally {
    // This run's session, and any an earlier run left (`STREAM_STOP_ALSO`, comma-separated ids),
    // stopped through the browser's own sign-in, not through the page: the page may be the part
    // that stopped the recipe. A write with a cookie needs the app's own Origin.
    const stop = (sessionId) =>
      context.request
        .post(`${web}/api/sessions/${encodeURIComponent(sessionId)}/stop`, {
          data: {},
          headers: { origin: new URL(web).origin },
        })
        .then(
          (response) => `status ${response.status()}`,
          (error) => `failed: ${String(error.message).split("\n")[0]}`,
        );
    for (const extra of (process.env.STREAM_STOP_ALSO ?? "").split(",").filter(Boolean))
      note(`stopping earlier session ${extra}: ${await stop(extra)}`);
    note(`stopping session ${id}: ${await stop(id)}`);
  }
};
