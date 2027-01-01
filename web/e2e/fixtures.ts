import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test as base } from "@playwright/test";

import { BUILD_A } from "./builds.ts";
import { type Forge, makeOperator, type Person, type Postgres, scratchDir, type Server, startForge, startPostgres, startServer } from "./rig.ts";

/**
 * What every browser test has: a server of its own on a database of its own, with its operator
 * (Ada), and a page that fails the test on any error the console writes, any request the content
 * policy blocks, and any accessibility violation `axe` finds where the test asks.
 */

interface Watched {
  readonly errors: string[];
  readonly violations: string[];
  /** Messages a test expects, as a failed load of a file an older build asks for. */
  allow(pattern: RegExp): void;
}

export interface Fixtures {
  /** Whether the test's server keeps logins (`--store-key-file`): set with `test.use`. */
  readonly keepsLogins: boolean;
  /** Whether the test's server keeps a store and repositories, so it answers a session's change: set with `test.use`. */
  readonly keepsChanges: boolean;
  /** Whether the test has a stand-in forge its server may ask: set with `test.use`. */
  readonly withForge: boolean;
  readonly forge: Forge | null;
  readonly server: Server;
  readonly ada: Person;
  readonly scratch: string;
  readonly watched: Watched;
}

interface WorkerFixtures {
  readonly pg: Postgres;
}

/** Records each content-policy violation where the test can read it, before any script of the page runs. */
const VIOLATIONS = `
  window.mendViolations = [];
  document.addEventListener("securitypolicyviolation", (e) => {
    window.mendViolations.push(e.violatedDirective + " " + (e.blockedURI || "inline") + " " + (e.sourceFile || "") + ":" + (e.lineNumber || 0));
  });
`;

export const watch = async (page: Page, watched: Watched): Promise<void> => {
  await page.addInitScript(VIOLATIONS);
  page.on("pageerror", (e) => watched.errors.push(`page error: ${e.message}`));
  page.on("console", (m) => {
    // Chromium logs every answer that is not 2xx: the API's refusals are answers the page shows in
    // words. A file of the console that fails to load is caught below instead.
    // A stream cut by a navigation is "net::ERR_INCOMPLETE_CHUNKED_ENCODING" here, an answer the
    // page handles.
    if (m.type() === "error" && !m.text().startsWith("Failed to load resource:")) watched.errors.push(`console: ${m.text()}`);
  });
  page.on("response", (r) => {
    const path = new URL(r.url()).pathname;
    if (path.startsWith("/assets/") && r.status() >= 400) watched.errors.push(`a file of the console failed to load: ${r.status()} ${path}`);
  });
  page.on("requestfailed", (r) => {
    const path = new URL(r.url()).pathname;
    if (path.startsWith("/assets/")) watched.errors.push(`a file of the console failed to load: ${r.failure()?.errorText ?? "failed"} ${path}`);
  });
};

const violationsOf = async (page: Page): Promise<string[]> => {
  try {
    return await page.evaluate(() => (window as unknown as { mendViolations?: string[] }).mendViolations ?? []);
  } catch {
    return [];
  }
};

export const test = base.extend<Fixtures, WorkerFixtures>({
  pg: [
    // oxlint-disable-next-line no-empty-pattern
    async ({}, use) => {
      const pg = await startPostgres();
      try {
        await use(pg);
      } finally {
        pg.stop();
      }
    },
    { scope: "worker", timeout: 120_000 },
  ],
  // oxlint-disable-next-line no-empty-pattern
  scratch: async ({}, use) => {
    await use(scratchDir());
  },
  keepsLogins: [false, { option: true }],
  withForge: [false, { option: true }],
  keepsChanges: [false, { option: true }],
  forge: async ({ scratch, withForge }, use) => {
    if (!withForge) return await use(null);
    const forge = await startForge(scratch);
    try {
      await use(forge);
    } finally {
      await forge.stop();
    }
  },
  server: async ({ pg, scratch, keepsLogins, keepsChanges, forge, page }, use, info) => {
    const db = pg.database(info.title.toLowerCase().slice(0, 30));
    // Before any stop, the page's files still loading finish, so no test fails on a font the stop refused.
    const settle = async () => {
      await page.evaluate(() => document.fonts.ready.then(() => undefined)).catch(() => undefined);
    };
    const server = await startServer(db, BUILD_A, scratch, { keepsLogins, keepsChanges, settle, ...(forge === null ? {} : { forge }) });
    try {
      await use(server);
    } finally {
      // The page outlives the server (this fixture needs it): what it still asks for while the
      // server stops must not reach a test's route, whose `route.fetch` would then fail a test
      // that passed. Its routes go first, and a handler still running is let go.
      await page.unrouteAll({ behavior: "ignoreErrors" }).catch(() => undefined);
      await server.stop();
      if (info.status !== info.expectedStatus) await info.attach("server.log", { body: server.log(), contentType: "text/plain" });
    }
  },
  ada: async ({ server, scratch }, use) => {
    await use(makeOperator(server.db, scratch));
  },
  watched: [
    async ({ page }, use) => {
      const allowed: RegExp[] = [];
      const watched: Watched = { errors: [], violations: [], allow: (p) => allowed.push(p) };
      await watch(page, watched);
      await use(watched);
      const violations = await violationsOf(page);
      const errors = watched.errors.filter((e) => !allowed.some((p) => p.test(e)));
      expect(violations, "requests the content policy blocked").toEqual([]);
      expect(errors, "errors the console wrote").toEqual([]);
    },
    { auto: true },
  ],
});

/** Fails on any accessibility violation axe finds on the page as it is now, in either theme. */
export const expectAccessible = async (page: Page): Promise<void> => {
  // The pointer off the page, so a hovered button is checked as it rests.
  await page.mouse.move(0, 0);
  // A dialog or menu that is still fading in reads as low contrast: check what stays on screen.
  await page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== "running"));
  const results = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
  const found = results.violations.map((v) => `${v.id}: ${v.help} (${v.nodes.map((n) => n.target.join(" ")).join(", ")})`);
  expect(found, "accessibility violations").toEqual([]);
};

export { expect };
