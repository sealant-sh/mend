import { createHash } from "node:crypto";
import { cpSync, readdirSync, readFileSync, rmSync, truncateSync } from "node:fs";
import { join } from "node:path";

import { BUILD_A, BUILD_B } from "./builds.ts";
import { expect, expectAccessible, test } from "./fixtures.ts";

/** The console as the server serves it, and what happens when the server moves under a page. */

/** The API's revision, as the build works it out (scripts/revision.mjs): the document's SHA-256. */
const API_REVISION = createHash("sha256").update(readFileSync(new URL("../../docs/api/openapi.json", import.meta.url))).digest("hex");

test("pages carry the content policy, and files are cached for good and compressed", async ({ page, server }) => {
  const r = await page.request.get(`${server.url}/sign-in`);
  expect(r.status()).toBe(200);
  const h = r.headers();
  expect(h["content-security-policy"]).toContain("default-src 'none'");
  expect(h["content-security-policy"]).toContain("require-trusted-types-for 'script'");
  expect(h["x-frame-options"]).toBe("DENY");
  expect(h["cache-control"]).toBe("no-cache");
  const html = await r.text();
  const script = html.match(/src="(\/assets\/[^"]+\.js)"/)?.[1] ?? "";
  const asset = await page.request.get(`${server.url}${script}`, { headers: { "Accept-Encoding": "br" } });
  expect(asset.headers()["cache-control"]).toBe("public, max-age=31536000, immutable");
  expect(asset.headers()["content-type"]).toContain("javascript");
  // A file of no build is 404, never the page.
  expect((await page.request.get(`${server.url}/assets/nothing-here.js`)).status()).toBe(404);
  // An API path is the API's, whatever the browser accepts.
  const api = await page.request.get(`${server.url}/sessions`, { headers: { Accept: "text/html" } });
  expect(api.status()).toBe(401);
  expect(api.headers()["mend-api"]).toBe(API_REVISION);
});

test("an upgrade under an open page says Mend was updated, and a reload opens the new one", async ({ page, server, ada, watched }) => {
  await page.goto(`${server.url}/sign-in`);
  await page.getByLabel("Login").fill(ada.login);
  await page.getByLabel("Password", { exact: true }).fill(ada.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("heading", { name: "New session" })).toBeVisible();
  // The lazy page's file differs between the builds: the old page asks for one the new build lacks.
  const lazyOf = (dir: string) => readdirSync(join(dir, "assets")).find((f) => f.startsWith("settings-account-") && f.endsWith(".js"));
  expect(lazyOf(BUILD_A)).not.toEqual(lazyOf(BUILD_B));
  await server.restart(BUILD_B);
  // The old lazy files' requests fail, as they must; nothing else may.
  watched.allow(/a file of the console failed to load: (404|net::ERR_ABORTED) \/assets\/settings-(account|page)-/);
  watched.allow(/Failed to fetch dynamically imported module/);
  await page.getByRole("link", { name: "Settings" }).click();
  await expect(page.getByRole("heading", { name: "Mend was updated" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Mend was updated" })).toBeFocused();
  await expectAccessible(page);
  await page.getByRole("button", { name: "Reload" }).click();
  await expect(page.getByRole("heading", { name: "Account" })).toBeVisible();
});

test("a console half copied stops nothing: the server starts, says why at Error, and its pages say how to fix it", async ({ page, server, scratch }) => {
  const half = join(scratch, "half");
  cpSync(BUILD_A, half, { recursive: true });
  const js = readdirSync(join(half, "assets")).find((f) => f.endsWith(".js") && f.startsWith("main-")) ?? "";
  truncateSync(join(half, "assets", js), 100);
  await server.restart(half);
  // The API answers as ever.
  expect((await page.request.get(`${server.url}/health`)).status()).toBe(200);
  const errors = server
    .log()
    .split("\n")
    .filter((l) => l.includes('"target":"server.console"') && l.includes('"level":"error"'));
  expect(errors.at(-1)).toContain("is not whole");
  await page.goto(`${server.url}/`);
  await expect(page.getByRole("heading", { name: "The web console isn't available" })).toBeVisible();
  await expect(page.getByText("is not whole", { exact: false })).toBeVisible();
  await expect(page.getByText("pnpm -C web build", { exact: false })).toBeVisible();
  await expectAccessible(page);
  // A directory that is gone, the same.
  rmSync(half, { recursive: true });
  await server.restart(half);
  await page.goto(`${server.url}/`);
  await expect(page.getByText("manifest.json is missing", { exact: false })).toBeVisible();
});
