// GitHub sometimes refuses a read without a credential part-way through: it answers the start of
// the ref listing, then refuses the rest. Mend says so in these words (mend#2072):
// "GitHub answered the start of this read, then refused the rest because Mend sent no credential."
// It lasts minutes and came on several nights of the daily run (SLNT-1506, SLNT-1561). A recipe
// step that clones a public GitHub repository waits a minute and tries once more when Mend says
// it, and notes that it did. It never tries a third time, so a run never hammers GitHub.
//
//   import { githubRefused, onceMoreIfGithubRefused } from "../scripts/github-refusal.mjs";
//   const id = await onceMoreIfGithubRefused("adopting spoon-ab12", note, page, () => adopt());

/** Mend's words for GitHub's part-way refusal of a read without a credential. */
export const GITHUB_PART_WAY = /answered the start of this read, then refused the rest/;

/** How long a step waits before its one more try. */
export const GITHUB_RETRY_MS = 60_000;

/** Whether `said` (an error, or the words a page shows) is GitHub's part-way refusal. */
export const githubRefused = (said) => GITHUB_PART_WAY.test(String(said?.message ?? said ?? ""));

/** Notes the refusal for `what`, then waits before the one more try. */
export const waitAfterGithubRefusal = async (what, note, page) => {
  note(
    `${what}: GitHub refused the read part-way (Mend: "answered the start of this read, then refused the rest"); waiting ${GITHUB_RETRY_MS / 1000} s and trying once more`,
  );
  await page.waitForTimeout(GITHUB_RETRY_MS);
};

/**
 * Runs `attempt`. When it fails with GitHub's part-way refusal, notes it, waits a minute and runs
 * it once more; that second answer, whatever it is, is the step's.
 */
export const onceMoreIfGithubRefused = async (what, note, page, attempt) => {
  try {
    return await attempt();
  } catch (error) {
    if (!githubRefused(error)) throw error;
    await waitAfterGithubRefusal(what, note, page);
    const answer = await attempt();
    note(`${what}: the second try went through`);
    return answer;
  }
};
