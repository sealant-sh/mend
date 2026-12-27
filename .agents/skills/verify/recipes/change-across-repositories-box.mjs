// A change across repositories with a real agent login (docs/adr/0032, phase 4; SLNT-1778): a Codex
// turn writes an API in one repository and a client that misreads it in another, Mend writes the
// description and tour and reads the change across both, and a comment on the second repository goes
// back to the agent, which answers it. Run the CLI batch first, then this under your own hold:
//
//   pnpm verify drive cli --recipe .agents/skills/verify/recipes/change-across-repositories.json
//   pnpm verify drive web --box --recipe change-across-repositories-box
//
// Stop the session it starts before release. What Mend writes is a model's: this checks where each
// stop and draft is, and notes their words for a person to read.
const DESKTOP = { width: 1440, height: 900 };
const PROMPT =
  'In `hello-world`, add a file `orders.js` holding exactly `export const order = (id) => ({ id, totalCents: 1200 });`. In `spoon-knife`, add a file `receipt.js` holding exactly `export const receipt = (order) => "Total: " + order.total;`, which prints the order that `hello-world` returns. Change nothing in `git-consortium`. Don\'t commit or stage anything. Reply in one sentence.';

const expect = (what, ok, seen) => {
  if (!ok) throw new Error(`${what}: ${JSON.stringify(seen)}`);
};
const visible = (locator) => locator.filter({ visible: true }).first();

/** Whether the pass of `kind` has ended, one way or the other. */
const ended = (kind) => (rows) =>
  ["completed", "failed"].includes(rows.find((row) => row.kind === kind)?.status);

export default async ({ page, web, capture, note }) => {
  const button = (name) => visible(page.getByRole("button", { name }));
  const settled = (ms = 700) => page.waitForTimeout(ms);
  const shot = async (name) => {
    await page.mouse.move(1, 1);
    for (const theme of ["light", "dark"]) {
      await page.evaluate(
        (dark) => document.documentElement.classList.toggle("dark", dark),
        theme === "dark",
      );
      await settled();
      await capture(`${name}-${theme}`);
    }
    await page.evaluate(() => document.documentElement.classList.remove("dark"));
  };
  const open = async (path) => {
    await page.goto(`${web}${path}`);
    await page.waitForFunction(() => window["__TSR_ROUTER__"] !== undefined);
    await settled(1_500);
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
  /** Reads until `done` says so; the model's passes and turns take minutes. */
  const until = async (what, read, done, minutes) => {
    const end = Date.now() + minutes * 60_000;
    for (;;) {
      const seen = await read();
      if (done(seen)) return seen;
      if (Date.now() > end) throw new Error(`${what} took over ${minutes} min`);
      await page.waitForTimeout(3_000);
    }
  };

  await page.setViewportSize(DESKTOP);
  await open("/new");
  const task = visible(page.getByRole("textbox", { name: "Task" }));
  await task.waitFor();
  await button(/^Project: /).click();
  await page.getByPlaceholder("Find a project").fill("tax-lines");
  await page
    .getByRole("option", { name: /^tax-lines/ })
    .first()
    .click();
  // The person's default agent is already picked when it is Codex.
  if ((await button(/^Agent and model: Codex/).count()) === 0) {
    await button(/^Agent and model: /).click();
    await page.getByRole("menuitemradio", { name: /^Codex/ }).click();
    await page.keyboard.press("Escape").catch(() => undefined);
  }
  await task.fill(PROMPT);
  await button("Start session").click();
  await page.waitForURL(/\/sessions\/[0-9a-f-]+$/, { timeout: 120_000 });
  const id = new URL(page.url()).pathname.split("/").at(-1);
  note(`started session ${id} from the composer; stop it with the checker CLI before release`);
  await visible(page.getByText(/^Worked for/)).waitFor({ timeout: 900_000 });

  const { change, checkpoints } = await call("query", "sessions.detail", { id });
  const opened = await call("mutate", "changes.openReview", {
    id: change.id,
    request: { idempotencyKey: `verify-box-${Date.now()}` },
  });
  const names = new Map(opened.repositories.map((each) => [each.changeId, each.name]));
  note(
    `repositories: ${JSON.stringify(opened.repositories.map((r) => [r.name, r.slice !== null]))}`,
  );
  note(`the turn's checkpoint: ${checkpoints.at(-1).ordinal} ${checkpoints.at(-1).trigger}`);
  expect(
    "the turn changed two of the three",
    opened.repositories.filter(({ slice }) => slice !== null).length === 2,
    opened.repositories,
  );

  // Mend's description and tour, over both.
  const passes = () => call("query", "changes.passes", { id: change.id });
  const passed = async (kind, queue) => {
    const [known] = (await passes()).filter((row) => row.kind === kind);
    if (known === undefined || known.status === "failed")
      await call("mutate", queue, { id: change.id });
    const rows = await until(`the ${kind} pass`, passes, ended(kind), 8);
    const row = rows.find((each) => each.kind === kind);
    expect(`the ${kind} pass completed`, row.status === "completed", row);
    return row;
  };
  await passed("tour", "changes.queueTour");
  const tour = await call("query", "changes.tour", { id: change.id });
  note(`description: ${tour.summary}`);
  note(`stops: ${JSON.stringify(tour.stops.map((s) => [s.repository ?? null, s.file, s.title]))}`);
  expect(
    "the tour stops in both repositories",
    ["hello-world", "spoon-knife"].every((name) => tour.stops.some((s) => s.repository === name)),
    tour.stops.map((s) => s.repository),
  );

  // Mend's read of the change, asked for from the page.
  await open(`/sessions/${id}/change`);
  await button("Read this change").waitFor({ timeout: 60_000 });
  await button("Read this change").click();
  await page.waitForTimeout(3_000);
  const read = (await until("the read pass", passes, ended("read"), 8)).find(
    (r) => r.kind === "read",
  );
  expect("the read pass completed", read.status === "completed", read);
  const drafts = [];
  for (const [changeId, name] of names)
    for (const each of await call("query", "changes.comments", { id: changeId }))
      if (each.state === "draft") drafts.push([name, each.file, each.line, each.body]);
  note(`drafts: ${JSON.stringify(drafts)}`);
  expect("a draft for a person to read", drafts.length > 0, read);
  await open(`/sessions/${id}/change`);
  await visible(page.getByText(/^Mend wrote this from checkpoint/)).waitFor({ timeout: 60_000 });
  note("the description reads as written from this change, not from an earlier checkpoint");
  // The worktree has no name, so its branch is long: each heading still shows where it started.
  const bases = await page.evaluate(() =>
    [...document.querySelectorAll('aside[aria-label="Files"] p > span[title]')]
      .filter((each) => each.previousElementSibling !== null)
      .map((each) => {
        const box = each.getBoundingClientRect();
        const column = each.closest("aside").getBoundingClientRect();
        return [each.title, box.width > 0 && box.right <= column.right];
      }),
  );
  note(`bases shown: ${JSON.stringify(bases)}`);
  expect(
    "both bases are in view",
    JSON.stringify(bases) ===
      JSON.stringify([
        ["master", true],
        ["main", true],
      ]),
    bases,
  );
  await shot("read-across-desktop");
  await button("Start tour").click();
  for (let at = 1; at <= tour.stops.length; at += 1) {
    await visible(page.getByText(`Tour · ${at} of ${tour.stops.length}`)).waitFor();
    if (at === 2) await shot("tour-across-desktop");
    await button(at === tour.stops.length ? "Finish tour" : "Next").click();
  }

  // A comment on the second repository, sent to the agent and answered.
  await button("Comment on lines of spoon-knife/receipt.js…").click();
  const lines = visible(page.getByRole("form", { name: /^Comment on lines of spoon-knife/ }));
  await lines.getByRole("button", { name: "Write a comment" }).click();
  await visible(page.getByRole("textbox", { name: /Comment on spoon-knife\/receipt.js/ })).fill(
    "This reads a field the order doesn't have. Use `totalCents`.",
  );
  await button("Add comment").click();
  await button(/^Send 1 comment to Codex/).click();
  await page.waitForURL((url) => !url.pathname.endsWith("/change"), { timeout: 120_000 });
  await visible(
    page.getByText("/workspace/repo/spoon-knife/receipt.js:1", { exact: false }),
  ).waitFor({ timeout: 60_000 });
  const second = [...names].find(([, name]) => name === "spoon-knife")[0];
  const answered = await until(
    "the agent's answer",
    () => call("query", "changes.comments", { id: second }),
    (rows) => rows.some((row) => row.answers?.some(({ outcome }) => outcome !== null)),
    10,
  );
  const answer = answered.flatMap((row) => row.answers ?? []).at(-1);
  note(
    `the agent answered: ${answer.outcome} at checkpoint ${answer.changedAt?.ordinal}: ${answer.body}`,
  );
  expect("the agent changed the file it was sent to", answer.outcome === "changed-code", answer);
  await open(`/sessions/${id}/change`);
  await visible(page.getByText(/^Changed the code at checkpoint/)).waitFor({ timeout: 60_000 });
  await shot("answered-desktop");
  await button("Show the edit").click();
  await visible(page.getByText("hello-world · no changes")).waitFor({ timeout: 60_000 });
  await shot("edit-desktop");
  note("Show the edit opens the range where only spoon-knife changed");
};
