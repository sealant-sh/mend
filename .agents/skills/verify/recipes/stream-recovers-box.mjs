// A conversation's stream carrying on after it stops (SLNT-1467): the flow
// `start-session.new-web-stream-recovers`. Run it as the verify skill's section 9 says, on a check
// VM under your own hold, with MEND_VERIFY_BOX_SSH and MEND_VERIFY_OUTER_URL exported:
//
//   pnpm verify drive web --box --recipe stream-recovers-box
//
// The drive signs in as the box's checker account. The recipe starts one Codex session in
// verify-fixture from the New session composer and warms it with a one-word turn. Turn 2 asks for
// a long reply and restarts Mend on the box (`mend server restart` over MEND_VERIFY_BOX_SSH) while
// its words stream, then looks for the reply carrying on in the same tab. Turn 3 asks for another
// and takes the browser offline for 20 seconds mid-reply. A new tab then reads both replies, and
// the recipe says whether they match. Last, on Settings > Devices, it makes an access key with the
// checker CLI while the tab is offline and looks for it once the tab is back online, then revokes
// it. The key's secret is never kept. Stop the session it starts with the checker CLI before
// release.
import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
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

/** The checker CLI, through the verify skill's guard, as the box's checker account. */
const checker = (args) =>
  run(join(import.meta.dirname, "..", "scripts", "guard", "mend"), args, {
    env: {
      ...process.env,
      XDG_CONFIG_HOME: join(homedir(), ".local/share/mend-boat-check/cli"),
      MEND_URL: process.env.MEND_VERIFY_OUTER_URL ?? "",
    },
  });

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
  note(`started session ${id}; stop it with the checker CLI before release`);
  await visible(page.getByText("Codex · turn 1", { exact: true })).waitFor({ timeout: TURN_MS });
  await field().waitFor({ timeout: TURN_MS });
  await stopTurn()
    .waitFor({ timeout: 60_000 })
    .catch(() => undefined);
  await turnOver();
  await page.waitForTimeout(1_000);

  // Turn 2: Mend restarts while the reply streams.
  await field().fill(LONG("how a write-ahead log keeps a database consistent"));
  await page.keyboard.press("Enter");
  await stopTurn().waitFor({ timeout: TURN_MS });
  const streaming = await grewPast(page, 2, 600, TURN_MS);
  note(`turn 2 had 600 characters on screen ${streaming}ms after its Stop showed`);
  await capture("turn2-streaming-before-restart");
  const atRestart = (await replyText(page, 2)).length;
  const restartFrom = Date.now();
  const restarted = await run("ssh", [...sshArgs(), "mend server restart"], {
    timeout: 300_000,
  }).then(
    ({ stdout }) => `exit 0; ${stdout.trim().split("\n").length} lines`,
    (error) => `failed: ${String(error.message).split("\n")[0]}`,
  );
  const restartMs = Date.now() - restartFrom;
  const atReady = (await replyText(page, 2)).length;
  note(
    `mend server restart on the box: ${restarted}, took ${restartMs}ms; the reply had ${atRestart} characters when it began and ${atReady} once it returned, with no reload`,
  );
  await capture("turn2-after-restart-returned");
  const carried = await grewPast(page, 2, atReady, 120_000);
  note(
    carried === null
      ? `turn 2's reply did not grow within 120s of Mend answering again`
      : `turn 2's reply grew again ${carried}ms after Mend answered again, in the same tab`,
  );
  await turnOver();
  await page.waitForTimeout(3_000);
  await capture("turn2-finished");
  const turn2 = normalized(await replyText(page, 2));

  // Turn 3: the browser goes offline for 20 seconds while the reply streams.
  await field().fill(LONG("how a consistent hash ring spreads keys across servers"));
  await page.keyboard.press("Enter");
  await stopTurn().waitFor({ timeout: TURN_MS });
  await grewPast(page, 3, 300, TURN_MS);
  await context.setOffline(true);
  const atOffline = (await replyText(page, 3)).length;
  await page.waitForTimeout(20_000);
  await capture("turn3-offline");
  const atOnline = (await replyText(page, 3)).length;
  await context.setOffline(false);
  const resumed = await grewPast(page, 3, atOnline, 120_000);
  note(
    `turn 3: ${atOffline} characters as the browser went offline, ${atOnline} after 20s offline; ${resumed === null ? "no growth within 120s of coming back online" : `grew again ${resumed}ms after coming back online`}`,
  );
  await capture("turn3-back-online");
  await turnOver();
  await page.waitForTimeout(3_000);
  await capture("turn3-finished");
  const turn3 = normalized(await replyText(page, 3));

  // A new tab reads both replies from Mend: they match what the tab that lived through it shows.
  const fresh = await context.newPage();
  await fresh.setViewportSize(DESKTOP);
  await fresh.goto(sessionUrl);
  await visible(fresh.getByText("Codex · turn 3", { exact: true })).waitFor({ timeout: 60_000 });
  await fresh.waitForTimeout(3_000);
  const fresh2 = normalized(await replyText(fresh, 2));
  const fresh3 = normalized(await replyText(fresh, 3));
  note(compare("turn 2", turn2, fresh2));
  note(compare("turn 3", turn3, fresh3));
  await fresh.close();
  // The same session reopened in this tab, for the screenshot (a capture is of this tab).
  await page.goto(sessionUrl);
  await visible(page.getByText("Codex · turn 3", { exact: true })).waitFor({ timeout: 60_000 });
  await page.waitForTimeout(2_000);
  await capture("reopened-both-replies");

  // Settings > Devices: an access key made while this tab is offline shows once it is back.
  await page.goto(`${web}/settings/devices`);
  await visible(page.getByRole("list", { name: "Access keys" }))
    .waitFor({ timeout: 30_000 })
    .catch(() => undefined);
  await page.waitForTimeout(2_000);
  const keyName = `w33-check-${Date.now().toString(36)}`;
  await context.setOffline(true);
  const made = await checker(["access-keys", "create", keyName, "--expires", "30d", "--json"]);
  // Only the id is kept: the secret is read and dropped here.
  const keyId = JSON.parse(made.stdout).key.id;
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
      ? `access key ${keyName} (made while the tab was offline) did not show within 60s of coming back online`
      : `access key ${keyName} (made while the tab was offline) showed ${shown}ms after coming back online, with no reload`,
  );
  await capture("devices-key-made-while-offline");
  await checker(["access-keys", "revoke", keyId]).then(
    () => note(`revoked access key ${keyId}`),
    (error) =>
      note(`could not revoke access key ${keyId}: ${String(error.message).split("\n")[0]}`),
  );
};
