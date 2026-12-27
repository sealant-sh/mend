// A change across the repositories of a project (docs/adr/0032, phase 4; SLNT-1778), in the web
// app's Change view. Run the CLI batch first: it makes the project `tax-lines` (hello-world and
// spoon-knife), writes in both in the worktree `totals`, then in spoon-knife alone, adds the
// repository git-consortium, and writes in hello-world alone. The third repository joins with
// nothing changed in it.
//
//   pnpm verify drive cli --recipe .agents/skills/verify/recipes/change-across-repositories.json
//   pnpm verify drive web --recipe change-across-repositories
//
// For real, against the server: the grouped files, ranges sliced at one moment in every repository,
// comments saved on the repository they are on, one message to the agent naming whole workspace
// paths, going back to a checkpoint in every repository, and a one-repository change beside it.
// Mend's drafts and tour are fixtures in the browser: the stack's agent login is fake, so no pass
// can write one. `change-across-repositories-box` reads them for real.
const DESKTOP = { width: 1440, height: 900 };
const PHONE = { width: 390, height: 844 };

const expect = (what, ok, seen) => {
  if (!ok) throw new Error(`${what}: ${JSON.stringify(seen)}`);
};
const visible = (locator) => locator.filter({ visible: true }).first();

export default async ({ page, web, capture, note }) => {
  const button = (name) => visible(page.getByRole("button", { name }));
  const settled = (ms = 600) => page.waitForTimeout(ms);
  const shot = async (name) => {
    for (const theme of ["light", "dark"]) {
      await page.evaluate(
        (dark) => document.documentElement.classList.toggle("dark", dark),
        theme === "dark",
      );
      await page.mouse.move(1, 1);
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
  /** The file column's repositories, each with its files, as a person reads them. */
  const column = () =>
    page.evaluate(() => {
      const aside = [...document.querySelectorAll('aside[aria-label="Files"]')].find(
        (each) => each.getClientRects().length > 0,
      );
      return [...(aside?.querySelectorAll("section[aria-label]") ?? [])]
        .filter((section) => section.querySelector("h4") !== null)
        .map((section) => ({
          name: section.getAttribute("aria-label"),
          words: section.innerText.replace(/\s+/g, " ").trim(),
          files: [...section.querySelectorAll("ul ul button")].map((each) =>
            each.innerText.replace(/\s+/g, " ").trim(),
          ),
        }));
    });
  const reviewed = async () => {
    await visible(page.getByText(/repositories changed|didn't change|changed between/)).waitFor({
      timeout: 60_000,
    });
    await settled();
    return column();
  };

  await page.setViewportSize(DESKTOP);
  await open("/");
  const projects = await call("query", "projects.list", undefined);
  const project = projects.find(({ name }) => name === "tax-lines");
  expect(
    "the project is there",
    project !== undefined,
    projects.map(({ name }) => name),
  );
  const detail = await call("query", "projects.detail", { id: project.id });
  const session = detail.sessions
    .filter((each) => each.label === "totals" || each.branch === "mend/totals")
    .toSorted((a, b) => (new Date(a.createdAt) < new Date(b.createdAt) ? 1 : -1))[0];
  expect("a session in the worktree totals", session !== undefined, detail.sessions.length);

  // The grouped change.
  await open(`/sessions/${session.id}/change`);
  const whole = await reviewed();
  note(`file column: ${JSON.stringify(whole)}`);
  expect(
    "three repositories in the project's order",
    whole.map(({ name }) => name).join() === "hello-world,spoon-knife,git-consortium",
    whole,
  );
  expect(
    "both changed ones list files",
    whole[0].files.length === 2 && whole[1].files.length === 1,
    whole,
  );
  expect("the branch and base are said", /mend\/totals ← .*master/.test(whole[0].words), whole[0]);
  expect(
    "the unchanged one is one quiet line",
    whole[2].words === "git-consortium · no changes",
    whole[2],
  );
  await visible(page.getByText("2 of 3 repositories changed")).waitFor();
  await shot("grouped-desktop");

  // One moment in every repository: each range changes only what was written in it.
  const chain = (await call("query", "sessions.detail", { id: session.id })).checkpoints;
  note(`checkpoints: ${chain.map((each) => `${each.ordinal} ${each.trigger}`).join(", ")}`);
  const compare = async (from, to) => {
    await button(/^Show changes: /).click();
    await page.getByRole("menuitem", { name: "Compare two checkpoints…" }).click();
    const dialog = page.getByRole("dialog", { name: "Compare two checkpoints" });
    await dialog.getByLabel("From").selectOption(from === 0 ? "base" : chain[from].id);
    await dialog.getByLabel("To").selectOption(chain[to].id);
    await dialog.getByRole("button", { name: "Show changes" }).click();
    await dialog.waitFor({ state: "detached" });
    await settled(2_500);
  };
  /** What each step between two checkpoints changed, by the server's own slices. */
  const change = (await call("query", "sessions.detail", { id: session.id })).change;
  const steps = [];
  for (let to = 1; to < chain.length; to += 1) {
    const opened = await call("mutate", "changes.openReview", {
      id: change.id,
      request: {
        idempotencyKey: `verify-step-${to}-${Date.now()}`,
        range: { from: chain[to - 1].id, to: chain[to].id },
      },
    });
    const changed = [];
    for (const repository of opened.repositories) {
      if (repository.slice === null) continue;
      const diff = await call("query", "changes.reviewDiff", {
        id: repository.changeId,
        sliceId: repository.slice.id,
      });
      if (diff.files.length > 0) changed.push(repository.name);
    }
    steps.push({ from: to - 1, to, changed });
  }
  note(`steps: ${JSON.stringify(steps)}`);
  const only = (name) => steps.find(({ changed }) => changed.join() === name);
  expect("a step that wrote in both", only("hello-world,spoon-knife") !== undefined, steps);
  expect("a step in spoon-knife alone", only("spoon-knife") !== undefined, steps);
  expect("a step in hello-world alone, once three", only("hello-world") !== undefined, steps);
  const step = only("spoon-knife");
  await compare(step.from, step.to);
  const ranged = await column();
  note(`checkpoint ${step.from} to ${step.to}: ${JSON.stringify(ranged)}`);
  expect(
    "the range shows spoon-knife's edit and hello-world with no changes",
    ranged.find(({ name }) => name === "hello-world")?.words === "hello-world · no changes" &&
      ranged.find(({ name }) => name === "spoon-knife")?.files.length === 1,
    ranged,
  );
  await shot("range-desktop");
  await button(/^Show changes: /).click();
  await page.getByRole("menuitem", { name: /^Whole change/ }).click();
  await settled(2_500);

  // Going back to a checkpoint puts every repository's files back, and going back again undoes it.
  const counted = async () => {
    const stats = await call("query", "changes.stats", { id: change.id });
    return `${stats.files} files +${stats.additions}`;
  };
  const before = await counted();
  const both = only("hello-world,spoon-knife").to;
  await button(/^Show changes: /).click();
  await page.getByRole("menuitem", { name: "Go back to a checkpoint…" }).click();
  const back = visible(page.getByRole("dialog"));
  await back.getByRole("combobox").selectOption(chain[both].id);
  await back.getByRole("button", { name: "Go back", exact: true }).click();
  await visible(page.getByText(`Went back to checkpoint ${both}.`, { exact: false })).waitFor({
    timeout: 120_000,
  });
  const gone = await counted();
  note(`went back to checkpoint ${both}: ${before} became ${gone}`);
  // Checkpoint `both` is before spoon-knife's tax and hello-world's untaxed line.
  expect("both repositories went back", gone === "3 files +5", gone);
  const [restore] = (await call("query", "sessions.detail", { id: session.id })).restores.slice(-1);
  const goBack = (checkpointId) =>
    call("mutate", "sessions.restoreCheckpoint", { id: session.id, checkpointId });
  // Where the change starts: nothing differs from any repository's base.
  await goBack(chain[0].id);
  const start = await counted();
  note(`went back to where the change starts: ${start}`);
  expect("every repository is at its base", start === "0 files +0", start);
  await goBack(restore.saved.id);
  expect("going back to the saved one undoes it", (await counted()) === before, await counted());
  await open(`/sessions/${session.id}/change`);
  await reviewed();

  // A comment on a file both repositories have, on the second one.
  await button("Comment on lines of spoon-knife/src/summary.ts…").click();
  const lines = visible(
    page.getByRole("form", { name: "Comment on lines of spoon-knife/src/summary.ts" }),
  );
  await lines.getByLabel("From line").fill("3");
  await lines.getByLabel("To line").fill("3");
  await lines.getByRole("button", { name: "Write a comment" }).click();
  await visible(
    page.getByRole("textbox", { name: /Comment on spoon-knife\/src\/summary.ts/ }),
  ).fill("Round per order, as `hello-world` does.");
  await button("Add comment").click();
  await visible(page.getByText("spoon-knife · summary.ts:3")).waitFor();
  await button("Comment on lines of hello-world/src/summary.ts…").click();
  const own = visible(
    page.getByRole("form", { name: "Comment on lines of hello-world/src/summary.ts" }),
  );
  await own.getByLabel("From line").fill("2");
  await own.getByLabel("To line").fill("2");
  await own.getByRole("button", { name: "Write a comment" }).click();
  await visible(
    page.getByRole("textbox", { name: /Comment on hello-world\/src\/summary.ts/ }),
  ).fill("Where does the rate come from?");
  await button("Add comment").click();
  await visible(page.getByText("hello-world · summary.ts:2")).waitFor();
  const opened = await call("mutate", "changes.openReview", {
    id: change.id,
    request: { idempotencyKey: `verify-comments-${Date.now()}` },
  });
  const kept = [];
  for (const { name, changeId } of opened.repositories)
    for (const each of await call("query", "changes.comments", { id: changeId }))
      kept.push([name, each.changeId === changeId, each.file, each.anchor?.newPath, each.line]);
  note(`comments kept: ${JSON.stringify(kept)}`);
  expect(
    "each is its own repository's, by its bare path",
    JSON.stringify(kept) ===
      JSON.stringify([
        ["hello-world", true, "src/summary.ts", "src/summary.ts", 2],
        ["spoon-knife", true, "src/summary.ts", "src/summary.ts", 3],
      ]),
    kept,
  );
  await shot("comments-desktop");

  // Mend's drafts and tour, as a pass would leave them: fixtures over the real reads.
  const third = opened.repositories[2];
  const at = new Date();
  const fixtures = {
    tour: {
      id: "fixture-tour",
      changeId: change.id,
      sessionId: session.id,
      summary:
        "Both `hello-world` and `spoon-knife` now export a `total` and a `rate`. `git-consortium` doesn't use either yet.",
      approach: null,
      stops: [
        ["The total", "hello-world", "src/summary.ts", 1],
        ["The tax", "spoon-knife", "src/summary.ts", 3],
        ["What reads it", "git-consortium", null, null],
      ].map(([title, repository, file, line]) => ({
        title,
        repository,
        file,
        line,
        endLine: null,
        narration: `Look at how ${repository} rounds.`,
        evidence: [],
        grounded: false,
      })),
      diffDigest: "fixture",
      createdAt: at,
    },
    draft: {
      id: "fixture-draft",
      changeId: third.changeId,
      file: null,
      line: null,
      endLine: null,
      anchor: null,
      authorKind: "mend",
      authorName: "Mend",
      body: "Nothing here reads the new `rate`.",
      kind: "note",
      suggestion: null,
      state: "draft",
      evidence: [],
      sentToSessionId: null,
      createdAt: at,
      updatedAt: at,
    },
  };
  await page.evaluate(
    ({ tour, draft, changeId }) => {
      const { queryClient } = window["__TSR_ROUTER__"].options.context;
      for (const query of queryClient.getQueryCache().getAll()) {
        const [path] = query.queryKey;
        if (!Array.isArray(path)) continue;
        const name = path.join(".");
        if (name === "changes.tour" && query.queryKey[1]?.input?.id === changeId)
          queryClient.setQueryData(query.queryKey, tour);
        if (name === "changes.comments" && query.queryKey[1]?.input?.id === draft.changeId)
          queryClient.setQueryData(query.queryKey, [draft]);
      }
    },
    { ...fixtures, changeId: change.id },
  );
  await button("Draft comment on git-consortium").waitFor();
  await settled();
  await shot("description-desktop");
  await button("Draft comment on git-consortium").click();
  await settled();
  await visible(page.getByText("Nothing here reads the new", { exact: false })).waitFor();
  await button("Start tour").click();
  await visible(page.getByText("Tour · 1 of 3")).waitFor();
  await settled(1_000);
  await shot("tour-first-desktop");
  await button("Next").click();
  await visible(page.getByText("Tour · 2 of 3")).waitFor();
  await settled(1_000);
  const stopIn = await page.evaluate(
    () =>
      document
        .querySelector("[data-tour-note]")
        ?.closest("[data-file]")
        ?.getAttribute("data-file") ?? null,
  );
  expect(
    "the second stop is in the other repository",
    stopIn === "spoon-knife/src/summary.ts",
    stopIn,
  );
  await shot("tour-second-desktop");
  await button("Next").click();
  await visible(page.getByText("Tour · 3 of 3")).waitFor();
  await button("Finish tour").click();
  note("the tour steps from hello-world to spoon-knife to git-consortium");

  // What the agent is sent: one message, whole workspace paths.
  await open("/new");
  const task = visible(page.getByRole("textbox", { name: "Task" }));
  await task.waitFor();
  await page.evaluate(async () => {
    const { platform } = window["__TSR_ROUTER__"].options.context.trpcClient;
    const defaults = await platform.sessionDefaults.query();
    if (defaults.harness !== "codex")
      await platform.setSessionDefaults.mutate({ ...defaults, harness: "codex" });
  });
  await open("/new");
  await task.waitFor();
  await button(/^Project: /).click();
  await page.getByRole("option", { name: "tax-lines", exact: true }).click();
  await button(/^Worktree: /).click();
  // Going back woke its workspace, so it can be listed as running rather than as a worktree.
  await visible(
    page
      .getByRole("option", { name: /totals/ })
      .or(page.getByRole("menuitemradio", { name: /^totals/ })),
  ).click();
  await task.fill("Say hello.");
  await task.press("Enter");
  const ID = /\/sessions\/([0-9a-f]{8}-[0-9a-f-]{27})/;
  await page.waitForURL((url) => ID.test(url.pathname), { timeout: 60_000 });
  const codex = ID.exec(new URL(page.url()).pathname)?.[1] ?? "";
  await open(`/sessions/${codex}/change`);
  await visible(page.getByRole("button", { name: /^Send 2 comments to Codex/ })).waitFor({
    timeout: 60_000,
  });
  await button("Choose and edit before sending…").click();
  const dialog = page.getByRole("dialog", { name: "Send to Codex" });
  const message = await dialog.getByLabel("What Codex receives").inputValue();
  note(
    `message: ${message
      .split("\n")
      .filter((line) => /^\d\./.test(line))
      .join(" | ")}`,
  );
  expect(
    "the message names both files by their workspace paths",
    message.includes("/workspace/repo/spoon-knife/src/summary.ts:3 — ") &&
      message.includes("/workspace/repo/hello-world/src/summary.ts:2 — "),
    message,
  );
  await shot("send-desktop");
  await dialog.getByRole("button", { name: /^Send 2 comments/ }).click();
  await page.waitForURL((url) => !url.pathname.endsWith("/change"), { timeout: 90_000 });
  await visible(
    page.getByText("/workspace/repo/spoon-knife/src/summary.ts:3", { exact: false }),
  ).waitFor({
    timeout: 60_000,
  });
  await shot("sent-desktop");
  const sent = [];
  for (const { changeId } of opened.repositories)
    for (const each of await call("query", "changes.comments", { id: changeId }))
      sent.push(each.sentToSessionId);
  expect(
    "both comments went to that session",
    sent.length === 2 && sent.every((id) => id === codex),
    sent,
  );
  note("one message carried both, and both comments read as sent");

  // The phone's picker.
  await page.setViewportSize(PHONE);
  await open(`/sessions/${session.id}/change`);
  await button(/^File 1 of 3: /).waitFor({ timeout: 60_000 });
  await shot("grouped-phone");
  await button(/^File 1 of 3: /).click();
  await visible(page.getByText("git-consortium · no changes")).waitFor();
  await shot("files-phone");
  const wide = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth);
  expect("no sideways scroll", !wide, wide);
  await page.keyboard.press("Escape");
  await page.setViewportSize(DESKTOP);

  // One repository: the view it had.
  const fixture = projects.find(({ name }) => name === "verify-fixture");
  const single = (await call("query", "projects.detail", { id: fixture.id })).sessions.find(
    (each) => each.branch === "mend/one-repository",
  );
  await open(`/sessions/${single.id}/change`);
  await visible(page.getByText("alone.ts")).waitFor({ timeout: 60_000 });
  await settled(1_500);
  expect(
    "no repository heading with one repository",
    (await column()).length === 0,
    await column(),
  );
  expect(
    "no count of repositories either",
    (await page.getByText(/repositories changed/).count()) === 0,
    "",
  );
  await shot("one-repository-desktop");
  note("verify-fixture, with one repository: no heading, no count, bare paths");
};
