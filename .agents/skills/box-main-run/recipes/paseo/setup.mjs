// acp.paseo-panel, step 1 of recipes/paseo-panel.sh: allow the plugin, then set the Mend plugin's
// Agent to Codex on the host's plugin page and read it back after its save. The select saves when it
// changes; a navigation inside that save drops it, and the agent then stays Claude, whose mode menu
// offers only Default and Plan (Sol's drives, 16 to 19 Dec; SLNT-1732).
const press = async (page, name) => {
  const buttons = page.getByRole("button", { name, exact: true });
  const count = await buttons.count();
  for (let index = 0; index < count; index += 1)
    await buttons
      .nth(index)
      .evaluate((element) => element.click())
      .catch(() => undefined);
  if (count > 0) await page.waitForTimeout(1_000);
  return count;
};

export default async ({ page, capture, note }) => {
  const P = process.env.PASEO_URL;
  const srv = process.env.PASEO_SRV;
  if (!P || !srv) throw new Error("set PASEO_URL and PASEO_SRV (paseo-panel.sh does)");
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.goto(P);
  await page
    .getByRole("button", { name: /^(Allow|Skip setup)$/ })
    .first()
    .waitFor({ timeout: 15_000 })
    .catch(() => undefined);
  await page.waitForTimeout(1_000);
  for (const name of ["Allow", "Skip setup", "Allow"])
    note(`pressed ${name}: ${await press(page, name)}`);
  await page.goto(`${P}/settings/hosts/${srv}/plugins/mend`);
  await page.waitForTimeout(2_500);
  for (const name of ["Allow", "Skip setup", "Allow"]) await press(page, name);
  const agent = () => page.getByRole("button", { name: /^Agent: / }).first();
  await agent().waitFor({ timeout: 20_000 });
  note(`plugin Agent before: ${await agent().innerText()}`);
  await agent().click();
  await page.waitForTimeout(800);
  const offered = (await page.locator("body").ariaSnapshot())
    .split("\n")
    .filter((line) => /Claude|Codex|Antigravity|Default/.test(line))
    .slice(0, 10);
  note(`plugin Agent options: ${offered.join(" | ")}`);
  await capture("agent-options");
  await page.getByText("Codex", { exact: true }).last().click();
  // Wait for the save to land before anything navigates: the label reads Codex once it has.
  let label = "";
  for (let tries = 0; tries < 20; tries += 1) {
    await page.waitForTimeout(500);
    label = await agent().innerText();
    if (/Codex/.test(label)) break;
  }
  await page.waitForTimeout(1_000);
  note(`plugin Agent after: ${label}`);
  if (!/Codex/.test(label))
    throw new Error(`not seen: the plugin's Agent reads Codex (it reads ${label})`);
  await page.reload();
  await agent().waitFor({ timeout: 20_000 });
  const kept = await agent().innerText();
  note(`plugin Agent after a reload: ${kept}`);
  if (!/Codex/.test(kept))
    throw new Error(`not seen: Codex kept after a reload (it reads ${kept})`);
  await capture("agent-codex");
};
