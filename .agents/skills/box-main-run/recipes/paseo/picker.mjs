// acp.paseo-panel, step 2 of recipes/paseo-panel.sh: after the plugin's Agent reads Codex, a new
// workspace on the clone, and its model picker: Mend among the providers with its mark, and under
// Mend the models of the agent the plugin runs (Codex's). The controls are the ones Sol's drives
// of 16 to 19 Dec used, where these parts were seen each night.
const visible = (locator) => locator.filter({ visible: true }).first();

export default async ({ page, capture, note }) => {
  const P = process.env.PASEO_URL;
  const clone = process.env.PASEO_CLONE;
  if (!P || !clone) throw new Error("set PASEO_URL and PASEO_CLONE (paseo-panel.sh does)");
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.goto(P);
  await page.waitForTimeout(2_000);
  await visible(page.getByRole("button", { name: "New workspace", exact: true })).click();
  await visible(page.getByRole("button", { name: "Workspace project", exact: true })).click();
  await page
    .getByRole("button", { name: "Add project", exact: true })
    .filter({ visible: true })
    .last()
    .click();
  await page.getByRole("textbox", { name: "Search folders", exact: true }).fill(clone);
  await page.waitForTimeout(1_000);
  await page.getByRole("button", { name: "Open project", exact: true }).click();
  await page.waitForTimeout(1_000);
  await visible(page.getByRole("button", { name: /Select model/ })).click();
  await page.waitForTimeout(800);
  const mend = visible(page.getByRole("button", { name: "Mend", exact: true }));
  await mend.waitFor({ timeout: 15_000 });
  // The mark is an inline SVG (an `img` in the ARIA tree), not an <img> tag.
  const mark = await mend.locator("svg, img, [role='img']").count();
  note(`provider list: Mend with ${mark} image(s)`);
  await capture("provider-list");
  await mend.click();
  await page.waitForTimeout(1_000);
  const models = (await page.locator("body").ariaSnapshot())
    .split("\n")
    .filter((line) => /GPT|Codex|o\d|gpt/i.test(line))
    .slice(0, 12);
  note(`models under Mend: ${models.join(" | ")}`);
  await capture("mend-models");
  await page.keyboard.press("Escape");
  const missing = [
    mark > 0 ? null : "Mend with its mark in the provider list",
    models.some((line) => /GPT|gpt/.test(line)) ? null : "Codex's models under Mend",
  ].filter(Boolean);
  if (missing.length > 0) throw new Error(`not seen: ${missing.join("; ")}`);
};
