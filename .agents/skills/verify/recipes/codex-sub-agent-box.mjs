// A sub-agent Codex starts, with a real Codex turn (SLNT-1762): one row that names the agent and
// says running, then completed, with no row for the wait or the agent's later activity. An agent
// whose parent ends its turn first reads started, and completed once it finishes, with no wait. One
// that Codex interrupts reads stopped. Run it against a server built from the commit under test:
//
//   pnpm verify drive web --box --recipe codex-sub-agent-box
//
// The drive signs in as the box's checker account. The recipe starts one Codex session in
// verify-fixture from the New session composer and prints its id: stop it with the checker CLI.
const DESKTOP = { width: 1280, height: 900 };
const PHONE = { width: 390, height: 844 };
const TURN_MS = 600_000;

/** The one of a locator's matches a person sees: the desktop and phone layouts are both in the page. */
const visible = (locator) => locator.filter({ visible: true }).first();

export default async ({ page, web, capture, note }) => {
  const send = async (words) => {
    await visible(page.getByRole("textbox", { name: "Message Codex" })).fill(words);
    await page.keyboard.press("Enter");
  };
  const stopTurn = () => visible(page.getByRole("button", { name: "Stop turn" }));
  const turnEnds = () => stopTurn().waitFor({ state: "hidden", timeout: TURN_MS });
  /** The rows a person sees for one agent, as they read. */
  const rowsOf = (agent) =>
    page
      .locator('[data-slot="trace-row"]')
      .filter({ hasText: "Sub-agent ·" })
      .filter({ has: page.getByText(agent, { exact: false }) })
      .filter({ visible: true });
  const reads = (agent, status) =>
    rowsOf(agent)
      .filter({ hasText: `Sub-agent · ${status}` })
      .first();
  /** One row for the agent, and nothing on the page that names Codex's own item types. */
  const oneRow = async (agent) => {
    const rows = await rowsOf(agent).count();
    if (rows !== 1) throw new Error(`${agent} has ${rows} rows, expected one`);
    const raw = await page
      .getByText(/subAgentActivity|collabAgentToolCall/)
      .filter({ visible: true })
      .count();
    if (raw !== 0) throw new Error(`${raw} plain rows still name Codex's own item types`);
    note(`${agent}: "${(await rowsOf(agent).innerText()).replace(/\s+/g, " ").trim()}", one row`);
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
    "Use your spawn_agent tool to start one sub-agent with the task name readme. Its task: run the shell command `sleep 25`, then read README.md and say in one sentence what it is for. Wait for it to finish, then reply with its sentence. Change no files.",
  );
  await visible(page.getByRole("button", { name: "Start session" })).click();
  await page.waitForURL(/\/sessions\/[0-9a-f-]+$/, { timeout: 120_000 });
  const id = new URL(page.url()).pathname.split("/").at(-1);
  note(`started session ${id} from the composer; stop it with the checker CLI`);

  await reads("readme", "running").waitFor({ timeout: TURN_MS });
  await oneRow("readme");
  await capture("sub-agent-running-desktop-light");
  await reads("readme", "completed").waitFor({ timeout: TURN_MS });
  await turnEnds();
  await oneRow("readme");
  await capture("sub-agent-completed-desktop-light");

  await send(
    "Use your spawn_agent tool to start one sub-agent with the task name sleeper. Its task: run the shell command `sleep 60`, then reply with the word awake. Do not wait for it: end your turn right after starting it, with the reply started.",
  );
  await stopTurn().waitFor({ timeout: 120_000 });
  await turnEnds();
  await reads("sleeper", "started").waitFor({ timeout: 10_000 });
  await oneRow("sleeper");
  await capture("sub-agent-after-its-turn-desktop-light");
  await reads("sleeper", "completed").waitFor({ timeout: TURN_MS });
  await oneRow("sleeper");
  note("sleeper finished after its parent's turn, with no wait, and its row says so");

  await turnEnds();
  await send(
    "Use your spawn_agent tool to start one sub-agent with the task name endless. Its task: run the shell command `sleep 600`. Then stop it with your interrupt_agent tool, and reply with the word interrupted.",
  );
  await reads("endless", "stopped").waitFor({ timeout: TURN_MS });
  await turnEnds();
  await oneRow("endless");

  await page.reload();
  await reads("endless", "stopped").waitFor({ timeout: 60_000 });
  await reads("readme", "completed").waitFor({ timeout: 60_000 });
  await reads("sleeper", "completed").waitFor({ timeout: 60_000 });
  note("a reload shows the same three rows");
  await capture("sub-agents-reloaded-desktop-light");
  await page.setViewportSize(PHONE);
  await page.waitForTimeout(500);
  await capture("sub-agents-reloaded-phone-light");
};
