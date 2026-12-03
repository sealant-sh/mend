// A queued message stopped before it runs, a running turn stopped, a restart while idle, and the
// tab's live updates after the network comes back (SLNT-1493): the flows
// `start-session.web-write`, `start-session.restart-idle-conversation` and
// `start-session.new-web-stream-recovers`. Run it as the verify skill's section 9 says, on a check
// VM under your own hold, with MEND_VERIFY_BOX_SSH and MEND_VERIFY_OUTER_URL exported:
//
//   pnpm verify drive web --box --recipe stop-queued-box
//
// The drive signs in as the box's checker account. The recipe starts one Codex session in
// verify-fixture and warms it with a one-word turn. Turn 2 runs `sleep 60`; while it runs, a
// message is queued behind it through the API (as `mend message --queue` sends it) and then
// stopped through the API (as the t3 gateway's and the phone's Stop on a queued message do): the
// queued message must read withdrawn and start no turn, and turn 2 must reply `slept`. Turn 3 runs
// `sleep 600` and is stopped with Stop turn; a message after it is answered. Mend then restarts on
// the box (`mend server restart` over MEND_VERIFY_BOX_SSH) with the session idle, and a message after
// it is answered. Last, on Settings > Devices, the tab goes offline for 20 seconds while a second
// browser makes an access key; the recipe notes how long the tab took to show it once back online,
// revokes the key (its secret is never kept) and stops the session through the API.
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);
const DESKTOP = { width: 1280, height: 900 };
const TURN_MS = 600_000;

/** The one of a locator's matches a person sees: the desktop and phone layouts are both in the page. */
const visible = (locator) => locator.filter({ visible: true }).first();

const sshArgs = () => {
  const value = process.env.MEND_VERIFY_BOX_SSH;
  if (value === undefined || value.trim() === "") throw new Error("export MEND_VERIFY_BOX_SSH");
  return value.trim().split(/\s+/);
};

/** Every turn of the session as the API reads it: ordinal, status, input's start, error. */
const turnsOf = (page, sessionId) =>
  page.evaluate(async (id) => {
    const answer = await fetch(`/api/sessions/${id}/turns`);
    if (!answer.ok) return `refused ${answer.status}`;
    const body = await answer.json();
    return (Array.isArray(body) ? body : (body.turns ?? [])).map((turn) => ({
      ordinal: turn.ordinal,
      status: turn.status,
      input: String(turn.input ?? "").slice(0, 40),
      error: turn.error ?? null,
    }));
  }, sessionId);

export default async ({ page, web, capture, note }) => {
  const context = page.context();
  const field = () => visible(page.getByRole("textbox", { name: "Message Codex" }));
  const stopTurn = () => visible(page.getByRole("button", { name: "Stop turn" }));
  const turnOver = () => stopTurn().waitFor({ state: "hidden", timeout: TURN_MS });
  // Sends `words` as the next turn once the composer takes them (SLNT-1488: words typed before the
  // page's script runs never reach it, so they go in again until Send turns on for them).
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
  await visible(page.getByText("Codex · turn 1", { exact: true })).waitFor({ timeout: TURN_MS });
  await field().waitFor({ timeout: TURN_MS });
  await stopTurn()
    .waitFor({ timeout: 60_000 })
    .catch(() => undefined);
  await turnOver();
  await page.waitForTimeout(1_000);

  // Turn 2 runs; a message queued behind it is stopped before it starts.
  await send("Run the shell command sleep 60, then reply with the single word slept.");
  await stopTurn().waitFor({ timeout: TURN_MS });
  await page.waitForTimeout(5_000);
  const queued = await page.evaluate(async (sessionId) => {
    const answer = await fetch(`/api/sessions/${sessionId}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        input: "Reply with the single word queued.",
        clientMessageId: crypto.randomUUID(),
        queue: true,
      }),
    });
    const body = await answer.json();
    return answer.ok && body._tag === "Turn"
      ? { turnId: String(body.turn.id), status: String(body.turn.status) }
      : { refused: `${answer.status} ${JSON.stringify(body).slice(0, 200)}` };
  }, id);
  note(`queued a message behind turn 2: ${JSON.stringify(queued)}`);
  await page.waitForTimeout(2_000);
  await capture("turn2-running-message-queued");
  if ("turnId" in queued) {
    const stopped = await page.evaluate(
      async (turnId) => (await fetch(`/api/turns/${turnId}/interrupt`, { method: "POST" })).status,
      queued.turnId,
    );
    note(`stopped the queued message: status ${stopped}`);
  }
  await page.waitForTimeout(2_000);
  await capture("turn2-running-queued-stopped");
  await turnOver();
  await page.waitForTimeout(10_000);
  await capture("turn2-finished-queued-withdrawn");
  note(`turns after turn 2 ended and 10s more: ${JSON.stringify(await turnsOf(page, id))}`);

  // Turn 3 runs a long command and is stopped with Stop turn; a message after it is answered.
  await send("Run the shell command sleep 600, then reply with the word done.");
  await stopTurn().waitFor({ timeout: TURN_MS });
  await page.waitForTimeout(15_000);
  await stopTurn().click();
  await turnOver();
  await page.waitForTimeout(2_000);
  await capture("turn3-stopped");
  await send("Reply with the single word after and change nothing.");
  await stopTurn()
    .waitFor({ timeout: 60_000 })
    .catch(() => undefined);
  await turnOver();
  await page.waitForTimeout(2_000);
  await capture("turn4-after-stop-answered");

  // Mend restarts while the session is idle; a message after it is answered.
  const restartFrom = Date.now();
  const restarted = await run("ssh", [...sshArgs(), "mend server restart"], {
    timeout: 300_000,
  }).then(
    () => "exit 0",
    (error) => `failed: ${String(error.message).split("\n")[0]}`,
  );
  note(`mend server restart with the session idle: ${restarted}, ${Date.now() - restartFrom}ms`);
  await page.goto(sessionUrl);
  await field().waitFor({ timeout: 120_000 });
  await page.waitForTimeout(3_000);
  await capture("after-restart-idle");
  const sentAt = Date.now();
  await send("Reply with the single word back and change nothing.");
  const startedIn = await stopTurn()
    .waitFor({ timeout: 120_000 })
    .then(
      () => Date.now() - sentAt,
      () => null,
    );
  note(
    startedIn === null
      ? "the message after the restart showed no running turn within 120s"
      : `the message after the restart started its turn ${startedIn}ms after it was sent`,
  );
  await turnOver();
  await page.waitForTimeout(2_000);
  await capture("turn5-after-restart-answered");
  note(`turns at the end: ${JSON.stringify(await turnsOf(page, id))}`);

  // Settings > Devices: an access key made in another browser while this tab is offline shows
  // once the tab is back online, at once rather than at the stream's 60-second idle timeout.
  await page.goto(`${web}/settings/devices`);
  await visible(page.getByRole("list", { name: "Access keys" }))
    .waitFor({ timeout: 30_000 })
    .catch(() => undefined);
  await page.waitForTimeout(2_000);
  const other = await context.browser().newContext({ storageState: await context.storageState() });
  const elsewhere = await other.newPage();
  await elsewhere.goto(`${web}/settings`);
  const keyName = `w54-check-${Date.now().toString(36)}`;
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
  await page.waitForTimeout(20_000);
  await context.setOffline(false);
  const backAt = Date.now();
  const shown = await visible(page.getByText(keyName))
    .waitFor({ timeout: 90_000 })
    .then(
      () => Date.now() - backAt,
      () => null,
    );
  note(
    shown === null
      ? `access key ${keyName} did not show within 90s of the tab coming back online`
      : `access key ${keyName} showed ${shown}ms after the tab came back online, with no reload`,
  );
  await capture("devices-key-made-while-offline");
  const revoked = await elsewhere.evaluate(
    async (key) =>
      (await fetch(`/api/me/access-keys/${encodeURIComponent(key)}`, { method: "DELETE" })).status,
    keyId,
  );
  note(`revoking access key ${keyId}: status ${revoked}`);
  await other.close();

  const stopped = await page.evaluate(
    async (sessionId) =>
      (
        await fetch(`/api/sessions/${sessionId}/stop`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        })
      ).status,
    id,
  );
  note(`stopping session ${id}: status ${stopped}`);
};
