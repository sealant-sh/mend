// Feature map as a project's tab, and your skills in Settings (SLNT-1761):
//
//   pnpm verify drive web --recipe feature-map-nav
//
// With Feature map off (the default): no Feature map or Skills in the sidebar, no Feature map
// column on Projects, Inbox / Projects / Settings on the phone's tab bar. Turned on in Settings →
// Appearance: still nothing in the sidebar; Projects gains a Feature map column (a map with three
// features and one open bug, and "No feature map yet"); the project's first tab is Feature map with
// its count; on the map the project's header and tabs stay, and the project name opens a picker
// that opens the other project's map; Ctrl K finds "<project> feature map". Settings lists Skills,
// and the old /skills and /skills/<id>?edit=1 addresses land on /settings/skills. Light and dark,
// desktop and 390px. The recipe makes two empty projects and a skill, and removes them at its end.

const DESKTOP = { width: 1280, height: 900 };
const PHONE = { width: 390, height: 844 };
const LEFT = /^fmnav-(maps|plain)-[a-z0-9]{4}$/;
const LEFT_SKILL = /^fmnav-skill-[a-z0-9]{4}$/;

const visible = (locator) => locator.filter({ visible: true }).first();

const skillMd = (name) =>
  `---\nname: ${name}\ndescription: A skill the feature-map-nav recipe made.\n---\n\n# ${name}\n`;

export default async ({ page, web, capture, note }) => {
  const settled = () => page.waitForTimeout(600);
  const path = () => new URL(page.url()).pathname;
  const hydrated = async () => {
    await page.waitForFunction(() => window["__TSR_ROUTER__"] !== undefined);
    await page.waitForFunction(() =>
      [...document.querySelectorAll("a[href], button")].some((element) =>
        Object.keys(element).some((key) => key.startsWith("__reactProps")),
      ),
    );
  };
  const open = async (to) => {
    await page.goto(`${web}${to}`);
    await hydrated();
    await settled();
  };
  const call = (route, input, kind = "query") =>
    page.evaluate(
      async ({ route: name, input: value, kind: verb }) => {
        let target = window["__TSR_ROUTER__"].options.context.trpcClient;
        for (const part of name.split(".")) target = target[part];
        return target[verb](value);
      },
      { route, input, kind },
    );
  const setTheme = async (theme) => {
    await page.evaluate(
      (on) => document.documentElement.classList.toggle("dark", on),
      theme === "dark",
    );
    await settled();
  };
  const both = async (name) => {
    for (const theme of ["light", "dark"]) {
      await setTheme(theme);
      await capture(`${name}-${theme}`);
    }
    await setTheme("light");
  };
  const pagesNames = async () =>
    page.evaluate(() =>
      [...document.querySelectorAll('[aria-label="Pages"] a')].map((link) =>
        link.textContent?.trim(),
      ),
    );
  const noOverflow = async (where) => {
    const wide = await page.evaluate(() => document.documentElement.scrollWidth);
    if (wide > PHONE.width) throw new Error(`${where} scrolls sideways at 390px (${wide}px wide)`);
  };

  await open("/");
  // What an earlier run left when it stopped partway.
  for (const left of (await call("projects.list")).filter((entry) => LEFT.test(entry.name)))
    await call("projects.remove", { id: left.id }, "mutate").catch(() => undefined);
  for (const left of (await call("skills.list")).filter((entry) => LEFT_SKILL.test(entry.name)))
    await call("skills.remove", { skillId: left.id }, "mutate").catch(() => undefined);

  const sfx = Math.random().toString(36).slice(2, 6);
  const mapped = await call("projects.createNew", { name: `fmnav-maps-${sfx}` }, "mutate");
  const plain = await call("projects.createNew", { name: `fmnav-plain-${sfx}` }, "mutate");
  const skillName = `fmnav-skill-${sfx}`;
  let skill = null;
  try {
    // A map for the first project: one area, three features, one open bug.
    const snapshot = await call("projects.featureMap", { id: mapped.id });
    const now = Date.now();
    const area = crypto.randomUUID();
    const feature = (name) => ({
      id: crypto.randomUUID(),
      name,
      description: `${name}, as the recipe wrote it.`,
      area,
      requires: [],
      release: "",
      source: null,
      updatedAt: now,
      preset: "Single session",
    });
    const features = [feature("Cart totals"), feature("Coupons"), feature("Refunds")];
    const map = {
      ...snapshot.map,
      areas: [{ id: area, name: "Checkout" }],
      features,
      bugs: [
        {
          id: crypto.randomUUID(),
          title: "Coupon applied twice",
          description: "Applying a coupon twice takes it off twice.",
          severity: "Normal",
          target: "",
          reproduction: "",
          features: [features[1].id],
          cause: null,
          fixes: [],
          history: [{ state: "Reported", at: now, by: "verify", note: "", duplicate: null }],
        },
      ],
    };
    await call(
      "projects.saveFeatureMap",
      { id: mapped.id, snapshot: { revision: snapshot.revision, map } },
      "mutate",
    );
    const created = await call(
      "skills.create",
      {
        scope: "user",
        projectId: null,
        name: skillName,
        description: "A skill the feature-map-nav recipe made.",
        files: [{ path: "SKILL.md", contents: skillMd(skillName) }],
      },
      "mutate",
    ).catch(() => null);
    skill = created?.skill ?? null;
    note(
      `made ${mapped.name} (a map: 3 features, 1 open bug), ${plain.name} (no map)${skill ? ` and skill ${skillName}` : ""}`,
    );

    // --- Off, the default -------------------------------------------------------------------
    await page.setViewportSize(DESKTOP);
    // The switch is kept per browser: a browser an earlier run turned it on in is put back.
    await open("/settings/appearance");
    const featureSwitch = visible(page.getByRole("switch", { name: "Feature map" }));
    if ((await featureSwitch.getAttribute("aria-checked")) === "true") {
      await featureSwitch.click();
      await page.waitForFunction(
        () => document.querySelector('[role="switch"][aria-checked="true"]') === null,
      );
    }
    await open("/projects");
    const offNames = await pagesNames();
    if (offNames.some((name) => /Feature map|Skills/.test(name ?? "")))
      throw new Error(`the sidebar lists ${JSON.stringify(offNames)}`);
    if ((await page.getByRole("columnheader", { name: "Feature map" }).count()) !== 0)
      throw new Error("Projects has a Feature map column while Feature map is off");
    note(
      `off: the sidebar's pages are ${JSON.stringify(offNames)}; Projects has no Feature map column`,
    );
    await both("off-projects-desktop");
    await page.setViewportSize(PHONE);
    await open("/projects");
    const tabs = await page
      .getByRole("navigation", { name: "Tabs" })
      .getByRole("link")
      .allTextContents();
    if (
      JSON.stringify(tabs.map((t) => t.trim())) !==
      JSON.stringify(["Inbox", "Projects", "Settings"])
    )
      throw new Error(`the phone's tab bar reads ${JSON.stringify(tabs)}`);
    await noOverflow("Projects");
    note(`off: the phone's tab bar reads ${JSON.stringify(tabs.map((t) => t.trim()))}`);
    await both("off-projects-phone");

    // --- Turn it on in Settings → Appearance --------------------------------------------------
    await page.setViewportSize(DESKTOP);
    await open("/settings/appearance");
    const toggle = visible(page.getByRole("switch", { name: "Feature map" }));
    if ((await toggle.getAttribute("aria-checked")) !== "true") await toggle.click();
    await page.waitForFunction(
      () => document.querySelector('[role="switch"][aria-checked="true"]') !== null,
    );
    note("turned on Feature map in Settings → Appearance");

    // --- Projects: the Feature map column -------------------------------------------------------
    await open("/projects");
    await visible(page.getByRole("columnheader", { name: "Feature map" })).waitFor();
    const mappedRow = page.getByRole("row").filter({ hasText: mapped.name });
    const plainRow = page.getByRole("row").filter({ hasText: plain.name });
    await visible(mappedRow.getByRole("link", { name: "3 features" })).waitFor();
    await visible(mappedRow.getByText("1 open bug")).waitFor();
    await visible(plainRow.getByText("No feature map yet")).waitFor();
    const onNames = await pagesNames();
    if (onNames.some((name) => /Feature map|Skills/.test(name ?? "")))
      throw new Error(`with Feature map on, the sidebar lists ${JSON.stringify(onNames)}`);
    note(
      `on: Projects' Feature map column reads "3 features / 1 open bug" and "No feature map yet"; the sidebar still lists ${JSON.stringify(onNames)}`,
    );
    await both("on-projects-desktop");

    // --- The map, inside its project ------------------------------------------------------------
    await mappedRow.getByRole("link", { name: "3 features" }).click();
    await page.waitForURL(new RegExp(`/projects/${mapped.id}/features`));
    await hydrated();
    const projectTabs = page
      .getByRole("navigation", { name: `${mapped.name} project` })
      .filter({ visible: true });
    await projectTabs
      .getByRole("link", { name: /^Feature map/ })
      .first()
      .waitFor();
    const tabNames = (await projectTabs.getByRole("link").allTextContents()).map((t) => t.trim());
    if (tabNames[0] !== "Feature map3")
      throw new Error(`the project's tabs read ${JSON.stringify(tabNames)}`);
    if (
      (await projectTabs
        .getByRole("link", { name: /^Feature map/ })
        .getAttribute("aria-current")) !== "page"
    )
      throw new Error("the Feature map tab is not marked open");
    await visible(page.getByText("Cart totals")).waitFor();
    note(
      `the map keeps the project's header and tabs: ${JSON.stringify(tabNames)}, Feature map marked open`,
    );
    await both("map-in-project-desktop");

    // The project picker in the header.
    const picker = visible(page.getByRole("button", { name: `${mapped.name}, switch project` }));
    await picker.click();
    const menu = visible(page.getByRole("menu"));
    await menu.getByText("Projects with a feature map").waitFor();
    await menu.getByText("No feature map yet").first().waitFor();
    await menu.getByText("3 features · 1 open bug").waitFor();
    await menu.getByRole("menuitem", { name: /All projects/ }).waitFor();
    note(
      "the header's picker lists 'Projects with a feature map' (3 features · 1 open bug), then 'No feature map yet', then All projects",
    );
    await both("map-picker-desktop");
    await menu.getByRole("menuitem", { name: new RegExp(`^${plain.name}`) }).click();
    await page.waitForURL(new RegExp(`/projects/${plain.id}/features`));
    await hydrated();
    await visible(
      page
        .getByRole("navigation", { name: `${plain.name} project` })
        .getByRole("link", { name: /^Feature map/ }),
    ).waitFor();
    note(`picking ${plain.name} opens its Feature map tab: ${path()}`);
    await both("map-other-project-desktop");

    // --- Ctrl K ---------------------------------------------------------------------------------
    await page.keyboard.press("Control+k");
    const palette = visible(page.getByRole("dialog"));
    await palette.waitFor();
    await page.keyboard.type(mapped.name);
    const hit = visible(
      palette.getByRole("option", { name: new RegExp(`${mapped.name} feature map`) }),
    );
    await hit.waitFor();
    await palette.getByText("3 features · 1 open bug").waitFor();
    note(`Ctrl K lists "${mapped.name} feature map" with "3 features · 1 open bug"`);
    await both("search-feature-map-desktop");
    await hit.click();
    await page.waitForURL(new RegExp(`/projects/${mapped.id}/features`));
    note(`opening it lands on ${path()}`);

    // --- Phone: the project's tab strip ---------------------------------------------------------
    await page.setViewportSize(PHONE);
    await open(`/projects/${mapped.id}/features`);
    await visible(
      page
        .getByRole("navigation", { name: `${mapped.name} project` })
        .getByRole("link", { name: /^Feature map/ }),
    ).waitFor();
    await noOverflow("the map");
    note(
      "phone: the map sits under the project's phone header and its tab strip, no sideways scroll",
    );
    await both("map-in-project-phone");

    // --- Skills in Settings ---------------------------------------------------------------------
    await page.setViewportSize(DESKTOP);
    await open("/settings");
    await visible(page.getByRole("link", { name: "Skills", exact: true })).click();
    await page.waitForURL(/\/settings\/skills$/);
    await hydrated();
    await visible(page.getByRole("heading", { name: "Skills", exact: true })).waitFor();
    await visible(page.getByRole("region", { name: "Your skills" })).waitFor();
    const marked = await page.evaluate(() =>
      [...document.querySelectorAll('a[aria-current="page"]')].map((link) =>
        link.textContent?.trim(),
      ),
    );
    if (!marked.includes("Skills"))
      throw new Error(`Settings marks ${JSON.stringify(marked)}, not Skills`);
    note(`Settings → Skills opens /settings/skills under the Settings sidebar, Skills marked`);
    await both("settings-skills-desktop");
    await open("/skills");
    if (path() !== "/settings/skills") throw new Error(`/skills went to ${path()}`);
    note("/skills lands on /settings/skills");
    if (skill !== null) {
      await open(`/skills/${skill.id}?edit=1`);
      if (path() !== `/settings/skills/${skill.id}`)
        throw new Error(`/skills/<id>?edit=1 went to ${path()}`);
      await visible(page.getByRole("button", { name: /^Save/ })).waitFor({ timeout: 20_000 });
      note(`/skills/<id>?edit=1 lands on /settings/skills/<id> with the editor open`);
      await both("skill-editor-redirect-desktop");
    }
    await page.setViewportSize(PHONE);
    await open("/settings/skills");
    await visible(page.getByRole("link", { name: "Settings" })).waitFor();
    await noOverflow("Settings → Skills");
    note("phone: Settings → Skills has Back to Settings and no tab bar");
    await both("settings-skills-phone");
    await page.setViewportSize(DESKTOP);
  } finally {
    await call("projects.remove", { id: mapped.id }, "mutate").catch(() => undefined);
    await call("projects.remove", { id: plain.id }, "mutate").catch(() => undefined);
    if (skill !== null)
      await call("skills.remove", { skillId: skill.id }, "mutate").catch(() => undefined);
    note("removed the recipe's projects and skill");
  }
};
