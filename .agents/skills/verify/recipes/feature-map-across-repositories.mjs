// The Feature map of a project of several repositories (docs/adr/0032, phase 6; SLNT-1788), end to
// end, on a stack or a check VM, after the recipe land-across-repositories (its stand-in for GitHub
// and its project `checkout` with two pull requests):
//
//   pnpm verify drive cli --recipe .agents/skills/verify/recipes/feature-map-across-repositories.json
//   (a stack only) node scripts/verify-stack/stack.mjs project-image atlas, as references/recipes.md says
//   pnpm verify drive web --recipe feature-map-across-repositories
//
// The batch connects Claude's published fake login, which lapses once Mend calls a model with it:
// drive the recipe soon after, and connect it again before a second run.
//
// Real: the repositories, their clones and commits, the sessions, their workspaces' folders, Mend's
// MCP tools and everything the map keeps and links. A stand-in: GitHub (scripts/github-standin.sh)
// and the process behind the name `claude` (scripts/fixtures/feature-map-agent.mjs).
//
// `atlas` starts with one repository and a map from then. It gets its second, is mapped whole, then
// gets a third while the first moves on, and is updated. `checkout` shows a change's pull requests.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const SCRIPTS = fileURLToPath(new URL("../scripts", import.meta.url));
const ask = (path) =>
  execFileSync(`${SCRIPTS}/github-standin.sh`, ["ask", path], { encoding: "utf8" }).trim();
const API = "checkout-api";
const WEB = "checkout-web";
const SDK = "checkout-sdk";
const ONLY_WEB = "feat/order-page";
/** The packed agent, in two: a project variable holds at most 4,096 bytes. */
const VARIABLES = ["FEATURE_MAP_AGENT_1", "FEATURE_MAP_AGENT_2"];
const INSTALL = `printf %s "$FEATURE_MAP_AGENT_1$FEATURE_MAP_AGENT_2" | base64 -d | gunzip > /tmp/feature-map-agent.mjs && node /tmp/feature-map-agent.mjs --install`;
const AREA = "00000000-0000-4000-8000-0000000000a1";
const EARLY = "00000000-0000-4000-8000-0000000000f1";
const CHANGE = "00000000-0000-4000-8000-0000000000c1";

const visible = (locator) => locator.filter({ visible: true }).first();
const expect = (what, ok, seen) => {
  if (!ok) throw new Error(`${what}: ${JSON.stringify(seen)}`);
};
const wordsOf = async (locator) => (await locator.innerText()).replace(/\s+/g, " ").trim();

const lines = (prompt, name) => prompt.split("\n").filter((line) => line.startsWith(`- ${name}:`));

const onLine = (link) => link.replace(".ts →", ".ts:1 →") + "#L1";

export default async ({ page, web, capture, note }) => {
  const settled = (ms = 700) => page.waitForTimeout(ms);
  const open = async (path) => {
    await page.goto(`${web}${path}`);
    await page.waitForFunction(() => window["__TSR_ROUTER__"] !== undefined);
    await settled(1_200);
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
  const shot = async (name) => {
    for (const theme of ["light", "dark"]) {
      await page.evaluate(
        (dark) => document.documentElement.classList.toggle("dark", dark),
        theme === "dark",
      );
      await settled(400);
      await capture(`${name}-${theme}`);
    }
    await page.evaluate(() => document.documentElement.classList.remove("dark"));
  };
  const dialog = page.getByRole("dialog");
  const button = (name) => visible(page.getByRole("button", { name, exact: true }));
  /** The files on screen that open on GitHub, as `words → repository@commit path`. */
  const links = () =>
    page.evaluate(() =>
      [...document.querySelectorAll('a[href^="https://github.com/northwind/"]')]
        .filter((link) => link.offsetParent !== null && link.href.includes("/blob/"))
        .map((link) => {
          const [, repository, ref, path] =
            /northwind\/([^/]+)\/blob\/([^/]+)\/(.*)$/.exec(link.href) ?? [];
          return `${link.textContent} → ${repository}@${ref.slice(0, 7)} ${path}`;
        }),
    );

  await page.setViewportSize({ width: 1440, height: 900 });
  await open("/settings/appearance");
  const flag = page.getByRole("switch", { name: /Feature map/ });
  if ((await flag.getAttribute("aria-checked")) !== "true") await flag.click();

  const projects = await call("query", "projects.list");
  const project = projects.find(({ name }) => name === "atlas");
  const checkout = projects.find(({ name }) => name === "checkout");
  expect(
    "both projects are there",
    project && checkout,
    projects.map(({ name }) => name),
  );
  const { id } = project;
  const read = () => call("query", "projects.featureMap", { id });
  const repositories = () => call("query", "projects.repositories", { id });
  const headOf = async (name, branch) => {
    const repository = (await repositories()).find((each) => each.name === name);
    const branches = await call("query", "projects.repositoryBranches", {
      id,
      repositoryId: repository.id,
    });
    return branches.find((each) => (branch ? each.name === branch : each.isDefault))?.sha;
  };
  const add = (name) =>
    call("mutate", "projects.addRepository", {
      id,
      repository: { source: { from: "url", url: `https://github.com/northwind/${name}` } },
    });
  const until = async (what, ready, timeout = 240_000) => {
    const end = Date.now() + timeout;
    for (;;) {
      const value = await ready();
      if (value) return value;
      if (Date.now() > end)
        throw new Error(`${what} never came: ${JSON.stringify((await read()).map.discovery)}`);
      await page.waitForTimeout(1_000);
    }
  };
  const features = `/projects/${id}/features`;
  const withoutVariables = async () => {
    const { variables } = await call("query", "environment.environment", { projectId: id });
    for (const left of variables.filter((each) => VARIABLES.includes(each.name)))
      await call("mutate", "environment.removeVariable", {
        projectId: id,
        variableId: left.id,
        request: { expectedRevision: left.revision },
      });
  };
  const started = [];
  const generate = async (title) => {
    await visible(page.getByRole("combobox", { name: "Agent" })).click();
    await page.getByRole("option", { name: /^Claude/ }).click();
    await visible(dialog.getByRole("button", { name: title, exact: true })).click();
    const refusal = dialog.getByRole("alert");
    const session = await until("the session", async () => {
      // A start Mend refused says why in the dialog, and no session follows.
      if (await refusal.isVisible()) throw new Error(await refusal.innerText());
      return (await read()).map.discovery?.session;
    });
    started.push(session);
    return session;
  };
  /** What the agent was told: the session's first message. */
  const promptOf = async (session) => {
    const { turns } = await call("query", "sessions.historyTurns", {
      id: session,
      cursor: null,
      limit: 5,
    });
    return turns.at(-1).input;
  };
  /** What the stand-in agent said of what it saw, newest last. */
  const saidBy = async (session) => {
    const { items } = await call("query", "sessions.historyItems", {
      id: session,
      cursor: null,
      limit: 100,
    });
    return items.filter(({ kind }) => kind === "assistant-message").map(({ text }) => text);
  };

  try {
    // One repository, and a map from then: nothing names a repository.
    await withoutVariables();
    const packed = gzipSync(readFileSync(`${SCRIPTS}/fixtures/feature-map-agent.mjs`)).toString(
      "base64",
    );
    for (const [at, name] of VARIABLES.entries())
      await call("mutate", "environment.createVariable", {
        projectId: id,
        request: { name, value: packed.slice(at * 4_000, (at + 1) * 4_000) },
      });
    await call("mutate", "projects.setInstallCommand", {
      id,
      request: { installCommand: INSTALL },
    });
    // A run cut short leaves its sessions going, and a repository with one is not removed.
    const live = async () =>
      (await call("query", "projects.detail", { id })).sessions.filter(
        ({ status }) => !["stopped", "failed", "completed"].includes(status),
      );
    for (const { id: left } of await live()) await call("mutate", "sessions.stop", { id: left });
    await until("the end of earlier sessions", async () => (await live()).length === 0);
    for (const { id: repositoryId, name } of (await repositories()).slice(1)) {
      note(`left from an earlier run: ${name}`);
      await call("mutate", "projects.removeRepository", { id, repositoryId, force: true });
    }
    const early = await headOf(API);
    const empty = await read();
    await call("mutate", "projects.saveFeatureMap", {
      id,
      snapshot: {
        revision: empty.revision,
        map: {
          reviewedCommit: early,
          areas: [{ id: AREA, name: "Checkout" }],
          features: [
            {
              id: EARLY,
              name: "Early totals",
              description: "Mapped with one repository.",
              area: AREA,
              requires: [],
              release: "",
              source: null,
              updatedAt: Date.now(),
              preset: "Single session",
              relatedProjects: [checkout.id],
              evidence: {
                files: ["src/summary.ts"],
                routes: [],
                services: [],
                verify: "Read it.",
                commit: early,
                session: AREA,
              },
              architecture: { commit: early, session: AREA, updatedAt: Date.now() },
            },
          ],
          changes: [],
          bugs: [],
          dismissed: [],
        },
      },
    });
    const bare = `src/summary.ts → ${API}@${early.slice(0, 7)} src/summary.ts`;
    await open(`${features}?feature=${EARLY}&tab=code`);
    expect("a file of one repository", (await links()).join() === bare, await links());
    const alone = await wordsOf(page.getByRole("main"));
    expect("no repositories are named", !/Repositor(y|ies) /.test(alone), alone);
    expect("the linked project is kept", /Related projects checkout/.test(alone), alone);
    await capture("01-one-repository");
    await open(features);
    await button("Generate feature map").click();
    await settled();
    const single = await wordsOf(dialog);
    expect("one branch, no sentence", !single.includes("Starts from"), single);
    expect(
      "the default branch is filled in",
      (await dialog.getByLabel("Branch").inputValue()) === "main",
      await dialog.getByLabel("Branch").inputValue(),
    );
    await capture("02-one-repository-dialog");

    // A second repository. What was mapped before still opens in the first.
    ask(`/move?repo=northwind/${WEB}&branch=${encodeURIComponent(ONLY_WEB)}`);
    await add(WEB);
    await open(`${features}?feature=${EARLY}&tab=code`);
    expect(
      "the earlier file still opens in the first",
      (await links()).join() === bare,
      await links(),
    );

    await open(features);
    await button("Generate feature map").click();
    const sentence = dialog.locator("#discovery-starts-from");
    await sentence.waitFor({ timeout: 30_000 });
    await settled(1_500);
    const byDefault = await wordsOf(sentence);
    note(`no branch: ${byDefault}`);
    expect(
      "each default branch",
      byDefault === `Starts from main in ${API} and ${WEB}.`,
      byDefault,
    );
    await dialog.getByLabel("Branch").fill(ONLY_WEB);
    await settled(500);
    const picked = await wordsOf(sentence);
    note(`${ONLY_WEB}: ${picked}`);
    expect(
      "where each starts",
      picked ===
        `Starts from ${ONLY_WEB} in ${WEB}, and from main in ${API}, which has no such branch.`,
      picked,
    );
    await shot("03-starts-from");
    await page.setViewportSize({ width: 390, height: 844 });
    await settled();
    await capture("04-phone-starts-from");
    // The dialog is laid out again at this width: a field filled before that keeps its old value.
    await page.setViewportSize({ width: 1440, height: 900 });
    await settled(1_000);
    await dialog.getByLabel("Branch").fill("");
    await settled(300);
    expect(
      "the branch is cleared",
      (await wordsOf(sentence)) === byDefault,
      await wordsOf(sentence),
    );
    await dialog.getByRole("radio", { name: "Rebuild from scratch" }).click();

    const apiHead = await headOf(API);
    const webHead = await headOf(WEB);
    const session = await generate("Generate feature map");
    note(`generating in ${session.slice(0, 8)}`);
    const start = visible(page.getByRole("radio", { name: /Start mapping/ }));
    await start.waitFor({ timeout: 300_000 });
    const told = await promptOf(session);
    for (const [name, sha] of [
      [API, apiHead],
      [WEB, webHead],
    ]) {
      const said = `- ${name}: /workspace/repo/${name}, from branch main at ${sha}`;
      expect("the prompt lists it", told.includes(said), [said, lines(told, name)]);
      note(said);
    }
    await capture("05-outline");
    await start.click({ force: true });
    await visible(page.getByRole("button", { name: /^Send/ })).click();
    await until("the map", async () => (await read()).map.discovery === null, 180_000);
    const { map } = await read();
    const commits = map.reviewedCommits.map((each) => `${each.name} ${each.commit}`);
    note(`read at: ${commits.join(", ")}`);
    expect(
      "a commit for each",
      commits.join() === [`${API} ${apiHead}`, `${WEB} ${webHead}`].join(),
      commits,
    );
    const words = await saidBy(session);
    const found = words.find((text) => text.startsWith("Found "));
    note(found);
    expect(
      "each folder is at the commit the prompt names",
      found === `Found ${API} at ${apiHead}, ${WEB} at ${webHead}`,
      words,
    );
    const refused = words.find((text) => text.startsWith("Refused: "));
    note(refused.replace(/\s+/g, " "));
    expect(
      "a file with no repository",
      /Nothing was saved.*- src\/summary\.ts/s.test(refused),
      words,
    );
    const totals = map.features.find(({ name }) => name === "Order totals");
    const files = totals.evidence.files;
    expect(
      "each file names its repository",
      files.join() === `${API}:src/summary.ts,${WEB}:src/summary.ts`,
      files,
    );

    // Every place that shows a file opens it in its own repository.
    const inApi = `${API}:src/summary.ts → ${API}@${apiHead.slice(0, 7)} src/summary.ts`;
    const inWeb = `${WEB}:src/summary.ts → ${WEB}@${webHead.slice(0, 7)} src/summary.ts`;
    await open(features);
    await settled(1_000);
    await shot("06-map");
    for (const [tab, wanted] of [
      ["code", [inApi, inWeb]],
      ["flows", [onLine(inWeb), onLine(inApi)]],
      ["state", [inApi, onLine(inWeb)]],
      ["schema", [inApi, onLine(inWeb)]],
    ]) {
      await open(`${features}?feature=${totals.id}&tab=${tab}`);
      await until(`links on ${tab}`, async () => (await links()).length > 0, 20_000);
      const shown = await links();
      note(`${tab}: ${shown.join(" | ")}`);
      expect(
        `files on ${tab}`,
        wanted.every((link) => shown.includes(link)),
        shown,
      );
      await capture(`07-${tab}`);
    }
    await open(`${features}?feature=${totals.id}&tab=code`);
    const code = await wordsOf(page.getByRole("main"));
    expect("the feature's repositories", code.includes(`Repositories ${API}, ${WEB}`), code);
    await shot("08-code");
    await visible(page.getByRole("button", { name: /Web readme/ })).click();
    await visible(dialog.getByText(`northwind/${WEB}`)).waitFor({ timeout: 20_000 });
    await capture("09-guide-in-the-second-repository");
    await open(`${features}/apis`);
    await visible(page.getByText("/totals")).click();
    await until("the operation", async () => (await links()).length > 0, 20_000);
    expect("the handler", (await links()).includes(onLine(inApi)), await links());
    await capture("10-apis");
    await open(`${features}/queries`);
    await visible(page.getByText("ordersByPage")).click();
    await until("the query", async () => (await links()).length > 0, 20_000);
    expect("the query's line", (await links()).includes(onLine(inWeb)), await links());
    await capture("11-queries");

    // The first moves on, a third joins, and the second stays.
    const moved = ask(`/move?repo=northwind/${API}&branch=main`);
    await add(SDK);
    await call("mutate", "projects.refresh", { id });
    await until("the new commit", async () => (await headOf(API)) === moved, 60_000);
    const sdkHead = await headOf(SDK);
    await open(features);
    await button("Generate feature map").click();
    await sentence.waitFor({ timeout: 30_000 });
    await dialog.getByRole("radio", { name: "Update from recent changes" }).click();
    await settled(1_500);
    const ranges = await wordsOf(dialog.getByRole("list").filter({ hasText: SDK }));
    note(`update: ${ranges}`);
    expect(
      "what each repository has since",
      ranges ===
        `${API}: new commits since ${apiHead.slice(0, 10)} ${WEB}: no new commits since ${webHead.slice(0, 10)} ${SDK}: new to the map, read whole`,
      ranges,
    );
    await shot("12-update");
    const update = await generate("Generate feature map");
    await until("the update", async () => (await read()).map.discovery === null, 300_000);
    const again = await promptOf(update);
    const wanted = [
      `- ${API}: ${apiHead}..${moved}`,
      `- ${WEB}: ${webHead}..${webHead}, no new commits`,
      `- ${SDK}: new to the map`,
    ];
    for (const range of wanted)
      expect("the update's prompt", again.includes(range), again.slice(0, 3_000));
    note(`the update's prompt: ${wanted.join(" | ")}`);
    const updated = (await read()).map;
    const after = updated.reviewedCommits.map((each) => each.commit);
    expect("every commit moved up", after.join() === [moved, webHead, sdkHead].join(), after);
    const client = updated.features.find(({ name }) => name === "Typed client");
    await open(`${features}?feature=${client.id}&tab=code`);
    expect(
      "the added repository's file",
      (await links()).join() ===
        `${SDK}:src/summary.ts → ${SDK}@${sdkHead.slice(0, 7)} src/summary.ts`,
      await links(),
    );
    await capture("13-added-repository");

    // The scan of one feature reads every repository too, and keeps what it read at. It is the last
    // start: Mend names its session with a model, and that call ends the stand-in's login.
    await open(`${features}?feature=${totals.id}&tab=code`);
    await button("Refresh architecture").click();
    await dialog.getByRole("combobox", { name: "Agent" }).selectOption("claude");
    await button("Start read-only scan").click();
    const apply = dialog.getByRole("button", { name: "Apply architecture" });
    await apply.waitFor({ timeout: 240_000 });
    await apply.click();
    await dialog.waitFor({ state: "detached", timeout: 30_000 });
    const { architecture } = (await read()).map.features.find((each) => each.id === totals.id);
    started.push(architecture.session);
    expect(
      "the scan's commits",
      architecture.commits?.map((each) => each.commit).join() === after.join(),
      architecture,
    );
    await open(`${features}?feature=${totals.id}&tab=flows`);
    await until("the scanned flow", async () => (await links()).length > 0, 20_000);
    expect("the scan's file", (await links()).join() === onLine(inWeb), await links());
    note("a scan of one feature kept each repository's commit");

    // A change on the map names each repository's pull request.
    const detail = await call("query", "projects.detail", { id: checkout.id });
    const landed = detail.sessions.find(({ branch }) => branch === "mend/tax-lines");
    const held = await call("query", "projects.featureMap", { id: checkout.id });
    await call("mutate", "projects.saveFeatureMap", {
      id: checkout.id,
      snapshot: {
        revision: held.revision,
        map: {
          areas: [{ id: AREA, name: "Checkout" }],
          features: [{ ...updated.features[0], id: EARLY, name: "Tax", area: AREA, requires: [] }],
          changes: [
            {
              id: CHANGE,
              title: "Show tax per line",
              goal: "Show tax per line",
              features: [EARLY],
              updatedAt: Date.now(),
              worktree: landed.worktreeId,
              steps: [],
              attempts: [],
            },
          ],
          bugs: [],
          dismissed: [],
        },
      },
    });
    await open(`/projects/${checkout.id}/features?feature=${EARLY}`);
    const overview = await wordsOf(page.getByRole("main"));
    expect("both pull requests", overview.includes(`${API} #41, ${WEB} #42`), overview);
    await shot("14-overview-pull-requests");
    await open(`/projects/${checkout.id}/features?feature=${EARLY}&change=${CHANGE}`);
    for (const name of [`${API} #41`, `${WEB} #42`])
      await visible(page.getByRole("link", { name })).waitFor({ timeout: 20_000 });
    await shot("15-change-pull-requests");
    note("the change links both pull requests by repository");
  } finally {
    await page.setViewportSize({ width: 1440, height: 900 });
    for (const session of started)
      await call("mutate", "sessions.stop", { id: session }).catch(() => undefined);
    await call("mutate", "projects.setInstallCommand", {
      id,
      request: { installCommand: project.installCommand ?? null },
    }).catch(() => undefined);
    await withoutVariables().catch(() => undefined);
  }
};
