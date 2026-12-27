// Landing a worktree of several repositories (docs/adr/0032, phase 5; SLNT-1786) in the web app: the
// Land dialog, a push that is refused while another lands, landing again, the pull requests' bodies,
// the conversation's line, the session's glyph and what its tab lists. GitHub is a stand-in
// (scripts/github-standin.sh says what of it is real). In order, on a stack or a check VM:
//
//   scripts/github-standin.sh up
//   pnpm verify drive cli --recipe .agents/skills/verify/recipes/land-across-repositories.json
//   (a stack only) node scripts/verify-stack/stack.mjs project-image checkout, as references/recipes.md says
//   pnpm verify drive cli --recipe .agents/skills/verify/recipes/land-across-sessions.json
//   scripts/github-standin.sh map checkout && scripts/github-standin.sh workspaces
//   pnpm verify drive web --recipe land-across-repositories
//
// `mend land` prints the same outcomes: end with `mend land <the session's id>` after more work.
// The session keeps running (`sleep`): `gh` answers only in its workspace. Stop it at the end.
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const STANDIN = fileURLToPath(new URL("../scripts/github-standin.sh", import.meta.url));
const ask = (path) => execFileSync(STANDIN, ["ask", path], { encoding: "utf8" }).trim();
const BRANCH = "branch=mend/tax-lines";
const WEB = "repo=northwind/checkout-web";
const ISSUE = "CHK-212";
const NOTE = "Please read the API first.";

const expect = (what, ok, seen) => {
  if (!ok) throw new Error(`${what}: ${JSON.stringify(seen)}`);
};
const visible = (locator) => locator.filter({ visible: true }).first();
const wordsOf = async (locator) => (await locator.innerText()).replace(/\s+/g, " ").trim();

const names = (body) => /^Also in this worktree: (.*)$/m.exec(body ?? "")?.[1] ?? null;

export default async ({ page, web, capture, note }) => {
  const settled = (ms = 700) => page.waitForTimeout(ms);
  const shot = async (name) => {
    for (const theme of ["light", "dark"]) {
      await page.evaluate(
        (dark) => document.documentElement.classList.toggle("dark", dark),
        theme === "dark",
      );
      await settled();
      await capture(`${name}-${theme}`);
    }
    await page.evaluate(() => document.documentElement.classList.remove("dark"));
    await settled();
  };
  const open = async (path) => {
    await page.goto(`${web}${path}`);
    await page.waitForFunction(() => window["__TSR_ROUTER__"] !== undefined);
    await settled(1_000);
  };
  const call = (kind, route, input) =>
    page.evaluate(
      ({ kind: verb, route: name, input: value }) => {
        let target = window["__TSR_ROUTER__"].options.context.trpcClient;
        for (const part of name.split(".")) target = target[part];
        return target[verb](value);
      },
      { kind, route, input },
    );
  const dialog = page.getByRole("dialog", { name: "Land tax-lines" });
  const button = (name) => dialog.getByRole("button", { name, exact: true });
  const body = (name) => JSON.parse(ask("/pulls"))[`northwind/${name}`]?.[0]?.body ?? null;
  const glyph = () =>
    visible(page.getByRole("tab", { name: /Show tax per line/ }))
      .locator("[data-slot=lump]")
      .getAttribute("data-pr");

  await page.setViewportSize({ width: 1440, height: 900 });
  await open("/");
  const project = (await call("query", "projects.list", undefined)).find(
    ({ name }) => name === "checkout",
  );
  expect("the project is there", project !== undefined, project);
  const { sessions } = await call("query", "projects.detail", { id: project.id });
  const session = sessions.find(({ branch }) => branch === "mend/tax-lines");
  expect("a session in tax-lines", session !== undefined, sessions.length);
  await call("mutate", "sessions.setLabel", {
    id: session.id,
    label: `${ISSUE} Show tax per line item`,
  });

  // Someone else's commit is on the web repository's branch: its push will be refused.
  ask(`/move?${WEB}&${BRANCH}`);
  await open(`/sessions/${session.id}/change`);
  const land = visible(page.getByRole("button", { name: "Land…" }));
  await land.waitFor({ timeout: 60_000 });
  await land.click();
  await dialog.waitFor();
  await settled(1_000);
  const rows = await dialog.getByRole("list", { name: "Repositories" }).getByRole("listitem").all();
  const said = await Promise.all(rows.map(wordsOf));
  note(`rows: ${JSON.stringify(said)}`);
  expect("a row for each repository", said.length === 3, said);
  expect("each names its own base", /→ main/.test(said[0]) && /→ master/.test(said[2]), said);
  expect("the unchanged one has nothing to land", said[2].endsWith("Nothing to land"), said[2]);
  const relation = (name) => dialog.getByLabel(`How ${name}'s pull request names ${ISSUE}`);
  const relations = [
    await relation("checkout-api").inputValue(),
    await relation("checkout-web").inputValue(),
  ];
  expect("Fixes first, Part of next", relations.join() === "fixes,part-of", relations);
  await shot("dialog");

  await button("Land 2 repositories").click();
  await button("Land checkout-web again").waitFor({ timeout: 120_000 });
  const result = await wordsOf(dialog);
  note(`result: ${result}`);
  const partly = "checkout-api landed. checkout-web wasn't pushed: the remote branch moved.";
  expect("which landed and which didn't", result.includes(partly), result);
  await shot("result");
  await button("Close").first().click();
  await settled(1_500);

  await open(`/sessions/${session.id}`);
  await page.getByText(partly).waitFor({ timeout: 30_000 });
  await shot("conversation");
  expect("the glyph is open", (await glyph()) === "open", await glyph());

  // Landing again offers only what didn't land, and links it to the one that did.
  ask(`/set?number=41&above=${encodeURIComponent(NOTE)}`);
  ask(`/unmove?${WEB}&${BRANCH}`);
  await open(`/sessions/${session.id}/change#land`);
  await button("Land checkout-web").waitFor({ timeout: 60_000 });
  await shot("again");
  await button("Land checkout-web").click();
  await dialog.waitFor({ state: "detached", timeout: 120_000 });
  await settled(400);
  await capture("landed");
  const api = body("checkout-api");
  const other = body("checkout-web");
  note(`api: ${api}`);
  note(`web: ${other}`);
  expect("api names web", names(api) === "northwind/checkout-web#42", names(api));
  expect("web names api", names(other) === "northwind/checkout-api#41", names(other));
  expect("a person's words stay", api.startsWith(`${NOTE}\n\n`), api.slice(0, 40));
  expect("api fixes the issue", api.includes(`\nFixes ${ISSUE}\n`), api);
  expect("web is part of it", other.includes(`\nPart of ${ISSUE}\n`), other);

  // What GitHub says later, asked for: a conflict, then one merged, then both.
  const states = [
    ["conflict", ["/set?number=42&mergeable=CONFLICTING"]],
    ["open", ["/set?number=42&mergeable=MERGEABLE", "/set?number=41&state=MERGED"]],
    ["merged", ["/set?number=42&state=MERGED"]],
  ];
  for (const [expected, changes] of states) {
    for (const change of changes) ask(change);
    await open(`/sessions/${session.id}/change#land`);
    await button("Check GitHub").click();
    await dialog.getByRole("button", { name: "Checking GitHub…" }).waitFor();
    await button("Check GitHub").waitFor({ timeout: 60_000 });
    await settled(1_200);
    if (expected === "conflict") await shot("settled");
    await button("Close").first().click();
    await settled(1_200);
    expect(`the glyph is ${expected}`, (await glyph()) === expected, await glyph());
    await visible(page.getByRole("tab", { name: /Show tax per line/ })).hover();
    await settled(900);
    const listed = await wordsOf(page.locator("[data-slot=tooltip-content]"));
    note(`${expected}: ${listed}`);
    expect("the tab lists both", /checkout-api #41 .*checkout-web #42/.test(listed), listed);
    await capture(`tab-${expected}`);
  }

  await open(`/sessions/${session.id}/details`);
  await page.getByText("checkout-web #42 merged").first().waitFor({ timeout: 30_000 });
  await capture("details");
  await page.setViewportSize({ width: 390, height: 844 });
  await open(`/sessions/${session.id}/change#land`);
  await dialog.waitFor();
  await settled(1_000);
  await capture("phone");

  // Open again, on GitHub and in Mend's record: Mend writes only to an open pull request, and
  // `mend land` comes next, with the third repository's.
  for (const number of [41, 42]) ask(`/set?number=${number}&state=OPEN`);
  await button("Check GitHub").click();
  await dialog.getByRole("button", { name: "Checking GitHub…" }).waitFor();
  await button("Check GitHub").waitFor({ timeout: 60_000 });
  await settled(1_200);
};
