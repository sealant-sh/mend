// Generate feature map's interview and the map charter (SLNT-1763, ADR 0033), end to end:
//
//   pnpm verify drive cli --recipe agent-login-connect     # Claude's published fake login
//   pnpm verify drive web --recipe feature-map-interview
//
// Real: Mend starts the session, its workspace's bridge carries the MCP calls, a question is an
// `agent_requests` row that waits until a person answers it, and the charter, the outline and the
// map are the project's. A stand-in: only the process behind the name `claude`
// (scripts/fixtures/feature-map-agent.mjs), since a stack has no agent login. Two project
// variables carry it, packed, and the project's install command puts it in place before the agent
// starts.
//
// It answers the first question beside the map after more than one of the server's 45-second holds,
// the second from the session at 390px, and skips the third; moves, renames and merges on the
// outline, reloads, and starts mapping; then reads and edits the charter, updates the map, and
// re-grills one topic and cancels. The project's install command and variable are put back at the
// end.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

const DESKTOP = { width: 1280, height: 900 };
const PHONE = { width: 390, height: 844 };
const PROJECT = "verify-fixture";
const AGENT = join(import.meta.dirname, "../scripts/fixtures/feature-map-agent.mjs");
const HELD_MS = 55_000;
/** The packed agent, in two: a project variable holds at most 4,096 bytes. */
const VARIABLES = ["FEATURE_MAP_AGENT_1", "FEATURE_MAP_AGENT_2"];
const INSTALL = `printf %s "$FEATURE_MAP_AGENT_1$FEATURE_MAP_AGENT_2" | base64 -d | gunzip > /tmp/feature-map-agent.mjs && node /tmp/feature-map-agent.mjs --install`;

const visible = (locator) => locator.filter({ visible: true }).first();
const expect = (ok, what) => {
  if (!ok) throw new Error(what);
};

const hydrated = async (page) => {
  await page.waitForFunction(() => window["__TSR_ROUTER__"] !== undefined);
  await page.waitForFunction(() =>
    [...document.querySelectorAll("a[href], button")].some((element) =>
      Object.keys(element).some((key) => key.startsWith("__reactProps")),
    ),
  );
  await page.waitForTimeout(600);
};

export default async ({ page, web, capture, note }) => {
  const open = async (to) => {
    await page.goto(`${web}${to}`);
    await hydrated(page);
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
  const setTheme = (theme) =>
    page.evaluate((on) => document.documentElement.classList.toggle("dark", on), theme === "dark");
  const both = async (name) => {
    for (const theme of ["light", "dark"]) {
      await setTheme(theme);
      await page.waitForTimeout(300);
      await capture(`${name}-${theme}`);
    }
    await setTheme("light");
  };
  const fits = async (where) => {
    const wide = await page.evaluate(() => document.documentElement.scrollWidth);
    expect(wide <= PHONE.width, `${where} scrolls sideways at 390px (${wide}px wide)`);
  };
  const button = (name) => visible(page.getByRole("button", { name, exact: true }));

  await page.setViewportSize(DESKTOP);
  await open("/settings/appearance");
  const flag = page.getByRole("switch", { name: /Feature map/ });
  if ((await flag.getAttribute("aria-checked")) !== "true") await flag.click();

  const project = (await call("projects.list")).find((each) => each.name === PROJECT);
  const id = project.id;
  const map = async () => (await call("projects.featureMap", { id })).map;
  const before = await call("projects.featureMap", { id });
  const packed = gzipSync(readFileSync(AGENT)).toString("base64");
  /** Take back the variables this recipe adds, now or left by a run that stopped partway. */
  const withoutVariables = async () => {
    const { variables } = await call("environment.environment", { projectId: id });
    for (const left of variables.filter((each) => VARIABLES.includes(each.name)))
      await call(
        "environment.removeVariable",
        { projectId: id, variableId: left.id, request: { expectedRevision: left.revision } },
        "mutate",
      );
  };
  const started = [];
  const until = async (what, ready, timeout = 240_000) => {
    const end = Date.now() + timeout;
    for (;;) {
      const value = await ready();
      if (value) return value;
      if (Date.now() > end)
        throw new Error(`${what} never came: ${JSON.stringify((await map()).discovery)}`);
      await page.waitForTimeout(500);
    }
  };
  const generate = async (dialog) => {
    await visible(page.getByRole("combobox", { name: "Agent" })).click();
    await page.getByRole("option", { name: /^Claude/ }).click();
    await visible(
      page.getByRole("dialog").getByRole("button", { name: dialog, exact: true }),
    ).click();
    const session = await until("the session", async () => (await map()).discovery?.session);
    started.push(session);
    return session;
  };
  const features = `/projects/${id}/features`;

  try {
    await withoutVariables();
    for (const [at, name] of VARIABLES.entries()) {
      const value = packed.slice(at * 4_000, (at + 1) * 4_000);
      const kept = await call(
        "environment.createVariable",
        { projectId: id, request: { name, value } },
        "mutate",
      );
      expect(kept.ok, `the project variable was refused: ${JSON.stringify(kept)}`);
    }
    await call(
      "projects.setInstallCommand",
      { id, request: { installCommand: INSTALL } },
      "mutate",
    );
    await call(
      "projects.saveFeatureMap",
      {
        id,
        snapshot: {
          revision: before.revision,
          map: { areas: [], features: [], changes: [], bugs: [], dismissed: [] },
        },
      },
      "mutate",
    );

    // Generate: the dialog, then what the agent reads before it asks.
    await open(features);
    await button("Generate feature map").click();
    await page.waitForTimeout(500);
    await capture("01-generate-dialog");
    const session = await generate("Generate feature map");
    note(`started session ${session.slice(0, 8)}`);
    const panel = page.getByRole("complementary").filter({ has: page.getByText("Read the code") });
    await visible(panel.getByText("CODEOWNERS")).waitFor({ timeout: 240_000 });
    await visible(page.getByText("src/web")).waitFor();
    expect(
      !(await panel.getByRole("radio").count()),
      "a question came before the reading was done",
    );
    await both("02-reading");

    // The first question waits longer than one hold of the server's, then takes Enter.
    await visible(panel.getByText("What should the map leave out?")).waitFor();
    const asked = Date.now();
    await visible(panel.getByText("Question 1 of 6")).waitFor();
    await visible(
      page.getByRole("navigation", { name: "Inbox" }).getByText("Waiting on you"),
    ).waitFor();
    await capture("03-question-scope");
    await page.waitForTimeout(HELD_MS);
    await page.keyboard.press("Enter");
    await visible(panel.getByText("How does your team slice this repository?")).waitFor();
    note(
      `question 1 answered with Enter ${Math.round((Date.now() - asked) / 1000)} s after it was asked`,
    );
    await visible(panel.getByText("Leave out docs")).waitFor();
    const scope = (await map()).charter;
    expect(scope.scope.exclude.join() === "docs", "the scope isn't in the charter");

    // The canvas previews the answer under the pointer.
    const main = page.getByRole("main");
    await visible(main.getByRole("heading", { name: "Refunds" })).waitFor();
    await both("04-slicing-recommended");
    await panel.getByRole("radio", { name: /By team/ }).hover({ force: true });
    await visible(main.getByRole("heading", { name: "Growth" })).waitFor();
    await capture("05-slicing-by-team-under-pointer");
    await page.mouse.move(10, 10);

    // Answered from the session, at a phone's width, in the person's own choice.
    await page.setViewportSize(PHONE);
    await open(`/sessions/${session}`);
    await visible(page.getByText("Answer 1 gives these areas")).waitFor();
    await fits("the session");
    await both("06-phone-session-question");
    await page.getByRole("radio", { name: /By product domain/ }).click({ force: true });
    await visible(page.getByRole("button", { name: /^Send/ })).click();
    await visible(page.getByText("What counts as one feature?")).waitFor();
    await capture("07-phone-session-next-question");

    // Back beside the map: the phone's answer is settled there. The third question is skipped.
    await open(features);
    await visible(page.getByText("Question 3 of 6")).waitFor();
    await fits("the map's panel");
    await capture("08-phone-panel");
    await page.setViewportSize(DESKTOP);
    await open(features);
    await visible(panel.getByText("By product domain")).waitFor();
    await capture("09-settled-from-the-phone");
    await visible(panel.getByRole("button", { name: "Skip", exact: true })).click();

    // The outline, changed on the canvas, kept over a reload, and nothing mapped yet.
    await visible(panel.getByText("Map these 3 areas and 7 features?")).waitFor();
    await both("10-outline");
    const card = (name) => page.locator("[data-outline-feature]").filter({ hasText: name });
    const area = (name) =>
      main.locator("section").filter({ has: page.getByRole("heading", { name, exact: true }) });
    await card("Order history").dragTo(area("Checkout"));
    await visible(area("Checkout").getByText("Order history")).waitFor();
    await card("Coupons").dblclick();
    await page.getByRole("textbox", { name: "Name of Coupons" }).fill("Discount codes");
    await page.keyboard.press("Enter");
    await page.getByRole("button", { name: "Change Accounts" }).click();
    await page.getByRole("menuitem", { name: "Merge into" }).hover();
    await page.getByRole("menuitem", { name: "Refunds" }).click();
    await visible(panel.getByText("Map these 2 areas and 7 features?")).waitFor();
    await page.getByRole("button", { name: "Change Guest checkout" }).click();
    await page.getByRole("menuitem", { name: "Split in two" }).click();
    await visible(panel.getByText("Map these 2 areas and 8 features?")).waitFor();
    await page.waitForTimeout(1_000);
    await open(features);
    await visible(area("Checkout").getByText("Discount codes")).waitFor();
    await visible(area("Refunds").getByText("Sign in with email")).waitFor();
    expect(
      (await map()).features.length === 0,
      "something was mapped before the outline was accepted",
    );
    await capture("11-outline-changed-and-reloaded");
    await page.setViewportSize(PHONE);
    await page.waitForTimeout(600);
    await fits("the outline");
    await capture("12-phone-outline");
    await page.setViewportSize(DESKTOP);
    await page.waitForTimeout(600);
    await panel.getByRole("radio", { name: /Start mapping/ }).click({ force: true });
    await visible(panel.getByRole("button", { name: /^Send/ })).click();
    await visible(panel.getByText("Mapping the outline")).waitFor();
    await capture("13-mapping");
    await until("the map", async () => {
      const now = await map();
      return now.discovery === null && now.features.length === 8;
    });
    const mapped = await map();
    note(
      `mapped ${mapped.areas
        .map(
          (each) =>
            `${each.name}: ${mapped.features
              .filter((f) => f.area === each.id)
              .map((f) => f.name)
              .join(", ")}`,
        )
        .join(" | ")}`,
    );
    expect(
      mapped.charter.slicing.areas.join() === "Checkout,Refunds",
      "the charter's areas aren't the accepted ones",
    );
    expect(
      mapped.features.some((each) => each.name === "Discount codes"),
      "the renamed feature wasn't mapped",
    );

    // The charter, read and changed by hand.
    await open(features);
    await button("Map charter").click();
    await visible(page.getByRole("dialog").getByText("By product domain")).waitFor();
    await both("14-map-charter");
    await button("Edit charter…").click();
    const size = page
      .getByRole("dialog")
      .getByRole("group", { name: "Feature size" })
      .getByLabel("Answer");
    await size.fill("One screen a shopper sees");
    await capture("15-edit-charter");
    await button("Save charter").click();
    await visible(page.getByRole("dialog").getByText("One screen a shopper sees")).waitFor();
    await visible(page.getByRole("dialog").getByText(/edited on/)).waitFor();
    await capture("16-charter-edited");
    await page.setViewportSize(PHONE);
    await page.waitForTimeout(600);
    await fits("the charter");
    await capture("17-phone-charter");
    await page.setViewportSize(DESKTOP);
    const edited = (await map()).charter;

    // An update follows the charter and asks nothing.
    await open(features);
    await button("Generate feature map").click();
    await page.getByRole("radio", { name: "Update from recent changes" }).click();
    await capture("18-update-dialog");
    await generate("Generate feature map");
    await until("the update", async () => {
      const now = await map();
      return now.discovery === null && now.features.some((each) => each.name === "Gift cards");
    });
    const updated = await map();
    const gift = updated.features.find((each) => each.name === "Gift cards");
    note(
      `the update put Gift cards in ${updated.areas.find((each) => each.id === gift.area)?.name}`,
    );
    expect(updated.areas.length === 2, "the update did not keep the charter's areas");

    // Re-grill one topic, answer it, and cancel: the charter goes back.
    await open(features);
    await button("Map charter").click();
    await button("Re-grill structure…").click();
    await page.getByRole("checkbox", { name: "Feature size" }).click();
    await page.waitForTimeout(400);
    await capture("19-re-grill-dialog");
    const again = await generate("Re-grill structure");
    await visible(panel.getByText("What counts as one feature?")).waitFor({ timeout: 240_000 });
    await visible(panel.getByText("Question 1 of 6")).waitFor();
    await panel.getByRole("radio", { name: /One screen/ }).click({ force: true });
    await visible(panel.getByRole("button", { name: /^Send/ })).click();
    await visible(panel.getByText("Outline ready")).waitFor();
    await capture("20-re-grill-outline");
    expect(
      (await map()).charter.featureSize === "One screen",
      "the re-grill's answer isn't in the charter",
    );
    page.once("dialog", (dialog) => void dialog.accept());
    await page.getByRole("button", { name: "Generation actions" }).click();
    await page.getByRole("menuitem", { name: "Cancel generation…" }).click();
    await until("the cancel", async () => (await map()).discovery === null);
    expect(
      JSON.stringify((await map()).charter) === JSON.stringify(edited),
      "cancelling did not bring the charter back",
    );
    await until("the withdrawn question", async () => {
      const requests = await call("sessions.historyRequests", {
        id: again,
        cursor: null,
        limit: 50,
      });
      return requests.requests.every((request) => request.status !== "pending");
    });
    await page.waitForTimeout(1_500);
    await capture("21-cancelled");
    note(
      "cancelled the re-grill: its question no longer waits and the charter is as it was edited",
    );
  } finally {
    await page.setViewportSize(DESKTOP);
    for (const session of started)
      await call("sessions.stop", { id: session }, "mutate").catch(() => undefined);
    await call(
      "projects.setInstallCommand",
      { id, request: { installCommand: project.installCommand ?? null } },
      "mutate",
    ).catch(() => undefined);
    await withoutVariables().catch(() => undefined);
  }
};
