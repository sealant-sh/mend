/** What one review comment contributes to a follow-up's instruction. */
export interface FollowUpPoint {
  readonly file: string | null;
  readonly line: number | null;
  readonly endLine: number | null;
  readonly body: string;
  readonly suggestion: string | null;
}

const anchorOf = ({ file, line, endLine }: FollowUpPoint): string =>
  file === null
    ? "the change as a whole"
    : line === null
      ? file
      : `${file}:${endLine === null || endLine === line ? `${line}` : `${line}-${endLine}`}`;

/**
 * The message the agent receives: the comments in order, each with where it sits, and how to treat
 * them. The app shows it for the person to edit before it goes; for an embed grant (docs/adr/0031)
 * the server builds it from the persisted comments, and no other words reach the agent.
 */
export const followUpInstruction = (
  branch: string,
  comments: ReadonlyArray<FollowUpPoint>,
): string => {
  const points = comments
    .map((comment, index) => {
      const proposal =
        comment.suggestion === null
          ? ""
          : `\n   Proposed replacement:\n${comment.suggestion
              .split("\n")
              .map((line) => `   ${line}`)
              .join("\n")}`;
      return `${index + 1}. ${anchorOf(comment)} — ${comment.body}${proposal}`;
    })
    .join("\n");
  return `This is a follow-up on your earlier work in this worktree, responding to review feedback. The branch ${branch} is already checked out with your work on it: keep working there, and do not start a new branch or reset it.

Review comments:
${points}

Address each point using your own judgment about how. Check your work with the repository's own build, tests, or typecheck; a check that still fails is something to report, not to force green. Report honestly what you changed and what you did not — if a point cannot or should not be done, say so plainly.`;
};
