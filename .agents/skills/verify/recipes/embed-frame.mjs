// A session's page in another tool's frame (docs/adr/0031; embed.md). Run the CLI batch first, once
// per stack, so the session `embed-change` exists:
//
//   pnpm verify drive cli --recipe .agents/skills/verify/recipes/embed-sessions.json
//   pnpm verify drive web --recipe embed-frame
//
// The recipe plays the tool: it serves a throwaway parent page on 127.0.0.1 (another site than the
// stack's `localhost` tunnel), mints links for that page's origin with the browser's own sign-in,
// and sets each as the parent's iframe `src` by script, so no link is in the parent's address. It
// captures the parent with the frame in it: the session at 420 and 900 px, light and dark; the
// Preview tab; a reload and a second open of a traded link; the same link opened in a tab first
// (refused, unspent) and then framed; a link framed by another origin (the browser refuses it,
// nothing spent); a link with no secret; an expired link; and the audit row. Each step throws when
// it does not see what it expects.
import { createServer } from "node:http";

const PARENT_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>A tool</title>
<style>body{margin:0;font:14px system-ui;background:#e7e7e3;color:#222}
.bar{padding:8px 12px;border-bottom:1px solid #ccc}iframe{border:0;display:block;background:#fff}</style>
</head><body><div class="bar">A tool · thread tab · Mend</div>
<iframe id="mend" title="Mend" width="420" height="780"></iframe>
<script>window.__heard=[];addEventListener("message",function(e){window.__heard.push({origin:e.origin,data:e.data})});</script>
</body></html>`;

/** A parent page on 127.0.0.1, at a port of its own; its origin is what a link is minted for. */
const serveParent = () =>
  new Promise((resolve) => {
    const server = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(PARENT_PAGE);
    });
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve({ server, origin: `http://127.0.0.1:${address.port}` });
    });
  });

/** A link's row id, from its path. */
const embedIdOf = (url) => new URL(url).pathname.slice("/embed/".length);

export default async ({ page, web, capture, note, registerSecret }) => {
  const webOrigin = new URL(web).origin;
  const expect = (holds, what) => {
    if (!holds) throw new Error(`not seen: ${what}`);
    return note(`seen · ${what}`);
  };

  // The session the CLI batch made, found through the app's own client.
  await page.goto(`${web}/`);
  await page.waitForFunction(() => window["__TSR_ROUTER__"] !== undefined, null, {
    timeout: 90_000,
  });
  const sessionId = await page.evaluate(async () => {
    const trpc = window["__TSR_ROUTER__"].options.context.trpcClient;
    const rows = await trpc.sessions.inbox.query();
    const row = rows.find((each) => JSON.stringify(each).includes('"embed-change"'));
    return row?.session.id ?? null;
  });
  expect(sessionId !== null, "the session embed-change in the inbox");

  const parent = await serveParent();
  const other = await serveParent();
  let minted = 0;
  const mint = async (frameOrigin) => {
    const answer = await page.request.post(`${web}/api/sessions/${sessionId}/embed-links`, {
      data: { frameOrigin, client: "bb" },
      headers: { origin: webOrigin },
    });
    if (!answer.ok()) throw new Error(`mint answered ${answer.status()}`);
    const { url } = await answer.json();
    minted += 1;
    await registerSecret(`embed-link-${minted}`, new URL(url).hash.slice(1));
    return url;
  };
  const frame = () => page.frameLocator("#mend");
  const openParent = async (at = parent) => {
    await page.goto(at.origin);
    await page.waitForFunction(() => Array.isArray(window["__heard"]));
  };
  const setFrame = (src, width) =>
    page.evaluate(
      ([to, wide]) => {
        const element = document.getElementById("mend");
        element.width = String(wide);
        element.src = to;
      },
      [src, width],
    );
  const heard = () => page.evaluate(() => window["__heard"]);
  const heardFromMend = async (data) =>
    (await heard()).some((each) => each.origin === webOrigin && each.data === data);
  const settle = () => page.waitForTimeout(800);

  try {
    // The session at 420 px, the side panel's width.
    const first = await mint(parent.origin);
    await page.setViewportSize({ width: 460, height: 860 });
    await openParent();
    await setFrame(first, 420);
    await frame().getByText("Open in Mend").waitFor({ timeout: 90_000 });
    await frame()
      .getByRole("tab", { name: /Change/ })
      .waitFor();
    await settle();
    expect(await heardFromMend("mend:embed-ready"), "mend:embed-ready from Mend's origin");
    expect(
      (await heard()).every((each) => each.origin === webOrigin),
      "every message from Mend's origin alone",
    );
    await capture("framed-420");
    await frame()
      .getByRole("tab", { name: /Preview/ })
      .click();
    await frame()
      .getByText(/A preview opens in your browser|This session has no Services yet/)
      .waitFor({ timeout: 30_000 });
    await settle();
    await capture("preview-420");
    await frame()
      .getByRole("tab", { name: /Change/ })
      .click();
    expect(
      (await frame().getByRole("button", { name: "Land…" }).count()) === 0,
      "no Land… inside the frame",
    );

    // The same view at 900 px, light and dark.
    await page.setViewportSize({ width: 940, height: 900 });
    await page.evaluate(() => {
      document.getElementById("mend").width = "900";
    });
    await settle();
    await capture("framed-900");
    const inner = page.frames().find((each) => each.url().startsWith(`${webOrigin}/embed/`));
    if (inner === undefined) throw new Error("the embed frame is not in the page");
    await inner.evaluate(() => document.documentElement.classList.add("dark"));
    await settle();
    await capture("framed-900-dark");
    await inner.evaluate(() => document.documentElement.classList.remove("dark"));

    // A reload of the frame: its address no longer holds the secret, and the link is spent.
    await page.setViewportSize({ width: 460, height: 860 });
    await openParent();
    await setFrame(`${webOrigin}/embed/${embedIdOf(first)}`, 420);
    await frame().getByText("This link was already used or has expired").waitFor();
    await settle();
    expect(await heardFromMend("mend:embed-expired"), "mend:embed-expired after a reload");
    await capture("reloaded");
    // The same link, secret and all, a second time.
    await openParent();
    await setFrame(first, 420);
    await frame().getByText("This link was already used or has expired").waitFor();
    await capture("used-again");

    // A fresh link opened in a tab first: refused, no bundle, the link unspent.
    const tabbed = await mint(parent.origin);
    const scripts = [];
    page.on("request", (request) => {
      if (request.resourceType() === "script") scripts.push(request.url());
    });
    await page.goto(tabbed);
    await page.getByText("This view opens inside a tool").waitFor();
    expect(scripts.length === 0, "no script bundle on the refusal page");
    expect(!page.url().includes("#"), "the refusal page drops the fragment from the address");
    await capture("outside");
    page.removeAllListeners("request");
    await openParent();
    await setFrame(tabbed, 420);
    await frame().getByText("Open in Mend").waitFor({ timeout: 60_000 });
    expect(true, "the same link, framed after the tab, opens: it was not spent");
    await capture("outside-then-framed");

    // A link for this parent, framed by another origin: the browser refuses it, nothing is spent.
    const elsewhere = await mint(parent.origin);
    await openParent(other);
    await setFrame(elsewhere, 420);
    await page.waitForTimeout(5_000);
    expect(
      (await frame().getByText("Open in Mend").count()) === 0,
      "another origin's frame shows nothing of the session",
    );
    expect(!(await heardFromMend("mend:embed-ready")), "another origin hears nothing");
    await capture("other-origin");
    await openParent();
    await setFrame(elsewhere, 420);
    await frame().getByText("Open in Mend").waitFor({ timeout: 60_000 });
    expect(true, "that link then opens in its own parent: the refused frame spent nothing");

    // A link with no secret in its address.
    const bare = await mint(parent.origin);
    await openParent();
    await setFrame(`${webOrigin}/embed/${embedIdOf(bare)}`, 420);
    await frame().getByText("This link was already used or has expired").waitFor();
    await capture("no-link");

    // A link past its minute.
    const late = await mint(parent.origin);
    note("waiting 62 s for a link to expire");
    await page.waitForTimeout(62_000);
    await openParent();
    await setFrame(late, 420);
    await frame().getByText("This link was already used or has expired").waitFor();
    await capture("expired");

    // What the organization's audit log says of the frames opened.
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto(`${web}/settings/organization/audit-log`);
    await page
      .getByText(/Opened .* in bb at http:\/\/127\.0\.0\.1:/)
      .first()
      .waitFor({
        timeout: 60_000,
      });
    await capture("audit");
  } finally {
    parent.server.close();
    other.server.close();
  }
};
