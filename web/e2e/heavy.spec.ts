import type { Page } from "@playwright/test";

import { signInAs } from "./api.ts";
import { expect, test } from "./fixtures.ts";
import type { Person, Postgres, Server } from "./rig.ts";

/**
 * The heavy cases, measured: sessions of about 20,000 events, written to their record as the server
 * writes events (each turn a run, text in pieces, a step every twenty, the end), and opened in the
 * browser. What each measures goes on the test's annotations and the console's output: how long
 * until the last turn shows, the longest gap between two frames while it read, how long typing
 * takes in the composer once it shows, and how long the earlier turns take to read. Their bounds
 * are loose: they are here to say where it hurts, and to fail if it gets far worse.
 */

const TURNS = 100;

/** A session of `TURNS` turns, turn n holding `perTurn(n)` events after its own queued one. */
const heavySession = async (server: Server, ada: Person, pg: Postgres, perTurn: { readonly small: number; readonly lastTen: number }) => {
  const op = await signInAs(server, ada);
  const project = await op.post<{ id: string }>("/projects", { name: "checkout", repositories: ["/srv/repos/checkout"] });
  const sid = (await op.post<{ id: string }>("/sessions", { project_id: project.body.id, title: "A long session" })).body.id;
  // As a record holds them: each turn's events right after its prompt, a turn at a time.
  for (let n = 1; n <= TURNS; n += 1) {
    const turn = (await op.post<{ id: string }>(`/sessions/${sid}/prompts`, { text: `Prompt ${n}` })).body.id;
    const k = n > TURNS - 10 ? perTurn.lastTen : perTurn.small;
    // Running, then pieces of text with a finished command every 20th, then settled. The server may
    // still be writing the session's own events: the session's row is locked first, as its writers
    // lock it (`store.append_event`), and its last_seq read only then, in a statement of its own.
    pg.sql(
      server.db,
      `BEGIN;
       SELECT 1 FROM sessions WHERE id = '${sid}' FOR UPDATE;
       WITH base AS (SELECT last_seq FROM sessions WHERE id = '${sid}'),
       written AS (
         INSERT INTO session_events (session_id, seq, kind, turn_id, data)
         SELECT '${sid}', (SELECT last_seq FROM base) + g,
           CASE WHEN g = 1 THEN 'turn.running' WHEN g = ${k} THEN 'turn.settled' WHEN g % 20 = 0 THEN 'turn.item' ELSE 'turn.text' END,
           '${turn}',
           CASE WHEN g = 1 THEN jsonb_build_object('turn_id', '${turn}')
                WHEN g = ${k} THEN jsonb_build_object('turn_id', '${turn}', 'outcome', 'completed')
                WHEN g % 20 = 0 THEN jsonb_build_object('turn_id', '${turn}', 'item', jsonb_build_object('id', 'i' || g, 'kind', 'command', 'status', 'finished', 'title', 'npm test', 'text', 'ok'))
                ELSE jsonb_build_object('turn_id', '${turn}', 'text', 'Piece ' || g || ' of turn ${n}. ') END
         FROM generate_series(1, ${k}) g
         RETURNING seq)
       UPDATE sessions SET last_seq = (SELECT max(seq) FROM written) WHERE id = '${sid}';
       COMMIT;`,
    );
  }
  // Each turn's row settled too, as its last event says: the page starts at the oldest open turn.
  pg.sql(server.db, `UPDATE turns SET phase = 'settled', outcome = 'completed', settled_at = now() WHERE session_id = '${sid}'`);
  const events = Number(pg.sql(server.db, `SELECT count(*) FROM session_events WHERE session_id = '${sid}'`));
  const lastTen = Number(pg.sql(server.db, `SELECT count(*) FROM session_events e JOIN turns t ON t.id = e.turn_id WHERE e.session_id = '${sid}' AND t.ordinal > ${TURNS - 10}`));
  return { sid, events, lastTen };
};

/** Signs in, and starts counting the longest gap between two frames, having seen it count one. */
const watchFrames = async (page: Page, server: Server, ada: Person) => {
  await page.goto(`${server.url}/sign-in`);
  await page.getByLabel("Login").fill(ada.login);
  await page.getByLabel("Password", { exact: true }).fill(ada.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("link", { name: "Home" })).toBeVisible();
  await page.evaluate(() => {
    const w = window as unknown as { mendLongest: number };
    w.mendLongest = 0;
    let last = performance.now();
    const frame = (now: number) => {
      w.mendLongest = Math.max(w.mendLongest, now - last);
      last = now;
      requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  });
  // The measure sees a freeze: one made on purpose is measured, then forgotten.
  await page.evaluate(() => {
    const end = performance.now() + 120;
    while (performance.now() < end) {
      // A freeze of the page's own, to see the measure count it.
    }
  });
  // Frames come in steps of about 16.7 ms, so a 120 ms freeze measures as 100 or a hair under.
  await expect.poll(() => page.evaluate(() => (window as unknown as { mendLongest: number }).mendLongest)).toBeGreaterThanOrEqual(90);
  await page.evaluate(() => {
    (window as unknown as { mendLongest: number }).mendLongest = 0;
  });
};

/** Opens `url` in the page and says, in ms by the page's own clock, when article `turn` first holds `text`. */
const shownAfter = (page: Page, url: string, turn: string, text: string): Promise<number> =>
  page.evaluate(
    ({ to, name, want }) =>
      new Promise<number>((done) => {
        const start = performance.now();
        window.history.pushState({}, "", to);
        window.dispatchEvent(new PopStateEvent("popstate"));
        const look = () => {
          const article = document.querySelector(`article[aria-label="${name}"]`);
          if (article !== null && (article.textContent ?? "").includes(want)) done(Math.round(performance.now() - start));
          else requestAnimationFrame(look);
        };
        requestAnimationFrame(look);
      }),
    { to: url, name: turn, want: text },
  );

const longest = (page: Page) => page.evaluate(() => Math.round((window as unknown as { mendLongest: number }).mendLongest));

/** Opens the session, and measures until its last turn's last piece shows, the typing, and the earlier turns read. */
const measure = async (page: Page, sid: string, lastPiece: string) => {
  // Timed in the page, checked on every frame: Playwright's own expect polls at growing steps
  // (0, 100, 350, 850, 1850 ms…), which would round every measure up to one of them.
  const toLastTurn = await shownAfter(page, `/s/${sid}`, `Turn ${TURNS}`, lastPiece);
  const freeze = await longest(page);
  const box = page.getByRole("textbox", { name: "Message to the agent" });
  await box.click();
  const typed = Date.now();
  await box.pressSequentially("Typing into a session that holds twenty thousand events.", { delay: 0 });
  const toType = Date.now() - typed;
  // The ten turns before, read when asked.
  await page.evaluate(() => {
    (window as unknown as { mendLongest: number }).mendLongest = 0;
  });
  const toEarlier = await page.evaluate(
    (name) =>
      new Promise<number>((done) => {
        const start = performance.now();
        const button = [...document.querySelectorAll("button")].find((b) => b.textContent === "Show earlier turns");
        button?.click();
        const look = () => (document.querySelector(`article[aria-label="${name}"]`) === null ? requestAnimationFrame(look) : done(Math.round(performance.now() - start)));
        requestAnimationFrame(look);
      }),
    `Turn ${TURNS - 10}`,
  );
  const earlierFreeze = await longest(page);
  return { toLastTurn, freeze, toType, toEarlier, earlierFreeze };
};

const report = (name: string, events: number, lastTen: number, m: Awaited<ReturnType<typeof measure>>) => {
  const said = `${name}: ${events} events, ${lastTen} in the last ten turns: last turn shown after ${m.toLastTurn} ms; longest frame gap opening ${m.freeze} ms; 60 keys typed in ${m.toType} ms; ten earlier turns read in ${m.toEarlier} ms (longest frame gap ${m.earlierFreeze} ms)`;
  test.info().annotations.push({ type: "measured", description: said });
  console.log(`heavy: ${said}`);
};

test("a session of 20,000 events opens with its last turns, the composer stays usable, and earlier turns read when asked", async ({ page, server, ada, pg }) => {
  test.setTimeout(240_000);
  const { sid, events, lastTen } = await heavySession(server, ada, pg, { small: 199, lastTen: 199 });
  await watchFrames(page, server, ada);
  const m = await measure(page, sid, `Piece 198 of turn ${TURNS}.`);
  report("spread", events, lastTen, m);
  expect(events).toBeGreaterThanOrEqual(20_000);
  expect(m.toLastTurn).toBeLessThan(120_000);
  expect(m.toType).toBeLessThan(15_000);
});

test("a long agent run, whose last ten turns hold several thousand events, opens and stays usable", async ({ page, server, ada, pg }) => {
  test.setTimeout(240_000);
  const { sid, events, lastTen } = await heavySession(server, ada, pg, { small: 155, lastTen: 600 });
  await watchFrames(page, server, ada);
  const m = await measure(page, sid, `Piece 599 of turn ${TURNS}.`);
  report("long run", events, lastTen, m);
  expect(events).toBeGreaterThanOrEqual(20_000);
  expect(lastTen).toBeGreaterThanOrEqual(5_000);
  expect(m.toLastTurn).toBeLessThan(120_000);
  expect(m.toType).toBeLessThan(15_000);
});

test("a session of one short turn opens: what opening costs before any record is read", async ({ page, server, ada }) => {
  const op = await signInAs(server, ada);
  const project = await op.post<{ id: string }>("/projects", { name: "checkout", repositories: ["/srv/repos/checkout"] });
  const sid = (await op.post<{ id: string }>("/sessions", { project_id: project.body.id, title: "A short session" })).body.id;
  expect((await op.post(`/sessions/${sid}/prompts`, { text: "Prompt 1" })).status).toBe(202);
  await watchFrames(page, server, ada);
  const shown = await shownAfter(page, `/s/${sid}`, "Turn 1", "Prompt 1");
  const said = `baseline: one short turn shown after ${shown} ms`;
  test.info().annotations.push({ type: "measured", description: said });
  console.log(`heavy: ${said}`);
});
