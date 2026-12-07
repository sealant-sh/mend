// The live copy's server side (ADR 0029, "The live copy"; SLNT-1593): the `worktree-capture`
// pointer on `/api/events`, and `GET /api/worktrees/:id/changed-files`, read as a client that
// keeps a copy of the session's files reads them.
//
// Run the CLI batch `live-copy-sessions.json` first, once per stack (it makes the worktree
// `live-copy` with `ONE.md`). Then start this recipe, and while it listens run
// `live-copy-write.json`, whose session waits a minute, prints `wrote at <ms>`, then writes
// `TWO.md`, makes `ONE.md` executable, links `LINK.md` to it and removes `README.md`:
//
//   pnpm verify drive cli --recipe .agents/skills/verify/recipes/live-copy-sessions.json
//   pnpm verify drive web --recipe live-copy &
//   pnpm verify drive cli --recipe .agents/skills/verify/recipes/live-copy-write.json
//
// It checks, and notes each as it goes:
// - a `worktree-capture` pointer naming the worktree arrives after the write, and when;
// - `from=start` lists the four files with their status, mode, size and link target;
// - each listed file's bytes, read with `raw?capture=<the listing's capture>`, hash to the blob id
//   the listing named;
// - `from=base` answers too, and an unknown `from` is refused.
import { createHash } from "node:crypto";

const WORKTREE = "live-copy";
/** How long the recipe listens for the write: the batch's session starts, waits 60 s, writes. */
const LISTEN_MS = 300_000;

/** Git's id for a blob of `bytes`. */
const blobId = (bytes) =>
  createHash("sha1")
    .update(Buffer.concat([Buffer.from(`blob ${bytes.length}\0`), bytes]))
    .digest("hex");

export default async ({ page, web, capture, note }) => {
  const failures = [];
  const fail = (words) => {
    failures.push(words);
    note(`FAILED: ${words}`);
  };
  const api = async (path) => {
    const response = await page.request.get(`${web}${path}`);
    return { status: response.status(), body: await response.body() };
  };
  const json = async (path) => {
    const { status, body } = await api(path);
    if (status !== 200) throw new Error(`${path} answered ${status}: ${body.toString("utf8")}`);
    return JSON.parse(body.toString("utf8"));
  };

  await page.goto(`${web}/projects`);
  await page.getByRole("main").getByRole("heading", { name: "Projects", exact: true }).waitFor();
  const projects = await json("/api/projects");
  const project = projects.find((row) => row.name === "verify-fixture");
  if (project === undefined) throw new Error("no project verify-fixture");
  const listing = await json(`/api/projects/${project.id}/worktrees`);
  const worktree = listing.worktrees.find((row) => row.name === WORKTREE);
  if (worktree === undefined)
    throw new Error(`no worktree ${WORKTREE}: run live-copy-sessions.json`);
  const changed = (from) => json(`/api/worktrees/${worktree.id}/changed-files?from=${from}`);

  const before = await changed("start");
  note(
    `before the write: capture ${before.observation.captureN} · ${before.files
      .map((file) => `${file.status} ${file.path}`)
      .join(", ")}`,
  );

  // The page's own event stream, as the web app's: every frame with the time it arrived.
  await page.evaluate(() => {
    window.mendLiveCopy = [];
    const source = new EventSource("/api/events");
    source.addEventListener("message", (message) =>
      window.mendLiveCopy.push({ at: Date.now(), data: message.data }),
    );
  });
  await page.waitForFunction(() =>
    window.mendLiveCopy.some((frame) => frame.data.includes('"opened"')),
  );
  note(`listening on /api/events for worktree ${worktree.id}; run live-copy-write.json now`);

  const pointers = () =>
    page.evaluate(
      (id) =>
        window.mendLiveCopy
          .map((frame) => ({ at: frame.at, event: JSON.parse(frame.data) }))
          .filter(({ event }) => event.type === "worktree-capture" && event.worktreeId === id),
      worktree.id,
    );
  // Each pointer is a cue to read the listing again; stop once it holds the write.
  const started = Date.now();
  let seen = 0;
  let after = null;
  let cue = null;
  while (Date.now() - started < LISTEN_MS && after === null) {
    const arrived = await pointers();
    if (arrived.length > seen) {
      for (const { at, event } of arrived.slice(seen))
        note(`pointer at ${at}: ${JSON.stringify(event)}`);
      seen = arrived.length;
      const read = await changed("start");
      if (read.files.some((file) => file.path === "TWO.md")) {
        after = read;
        cue = arrived.at(-1);
      }
    }
    await page.waitForTimeout(250);
  }
  if (after === null || cue === null) {
    fail(`no worktree-capture pointer led to a listing with TWO.md within ${LISTEN_MS / 1000} s`);
    throw new Error(failures.join("; "));
  }
  if (cue.event.projectId !== project.id) fail(`the pointer names project ${cue.event.projectId}`);
  note(
    `listing after pointer: capture ${after.observation.captureN} (${after.observation.captureId}) · registered ${after.observation.observedAt} · pointer arrived ${new Date(cue.at).toISOString()}`,
  );

  const byPath = new Map(after.files.map((file) => [file.path, file]));
  const expect = (path, fields) => {
    const file = byPath.get(path);
    if (file === undefined) return fail(`${path} is not listed`);
    for (const [key, value] of Object.entries(fields))
      if (file[key] !== value)
        fail(`${path}: ${key} is ${JSON.stringify(file[key])}, not ${JSON.stringify(value)}`);
    note(`${path}: ${JSON.stringify(file)}`);
  };
  expect("TWO.md", { status: "added", mode: "100644", size: 4, previousBlob: null });
  expect("ONE.md", { status: "added", mode: "100755", size: 4 });
  expect("LINK.md", { status: "added", mode: "120000", linkTarget: "ONE.md" });
  expect("README.md", { status: "deleted", mode: null, size: null, blob: null });
  if (after.truncated) fail("the listing says it was truncated");

  // The bytes pinned to the listing's capture are the blob it named.
  const captureId = after.observation.captureId;
  for (const file of after.files) {
    if (file.blob === null || file.mode === "120000") continue;
    const path = `/api/worktrees/${worktree.id}/raw?path=${encodeURIComponent(file.path)}&capture=${captureId}`;
    const { status, body } = await api(path);
    if (status !== 200) {
      fail(`raw ${file.path} at the listing's capture answered ${status}`);
      continue;
    }
    const id = blobId(body);
    if (id === file.blob)
      note(
        `raw ${file.path} @ ${captureId.slice(0, 12)}: ${body.length} bytes, blob ${id} = listed`,
      );
    else fail(`raw ${file.path}: blob ${id}, listed ${file.blob}`);
  }

  const base = await changed("base");
  note(
    `from=base: capture ${base.observation.captureN} · ${base.files.map((file) => `${file.status} ${file.path}`).join(", ")}`,
  );
  const baseFile = (path) => base.files.find((file) => file.path === path);
  if (baseFile("README.md")?.status !== "deleted")
    fail("from=base does not list README.md deleted");
  if (baseFile("TWO.md")?.blob !== byPath.get("TWO.md")?.blob)
    fail("from=base names another blob for TWO.md than from=start");
  const refused = await api(`/api/worktrees/${worktree.id}/changed-files?from=yesterday`);
  note(`from=yesterday answered ${refused.status}`);
  if (refused.status !== 400) fail(`from=yesterday answered ${refused.status}, not 400`);

  // The web app's own view of the worktree still loads beside it.
  await page.goto(`${web}/projects/${project.id}/worktrees`);
  await page.getByRole("main").getByText(WORKTREE).first().waitFor();
  await capture("worktrees-tab");

  // What a person sees asking for it in the browser.
  await page.goto(`${web}/api/worktrees/${worktree.id}/changed-files?from=start`);
  await capture("changed-files-start");

  if (failures.length > 0) throw new Error(failures.join("; "));
};
