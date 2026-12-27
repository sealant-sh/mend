import { type StartingRepository, startsFromParts } from "#/lib/starts-from";

/** Where each of a project's repositories starts, in a sentence: a branch is in the code face. */
export function StartsFromSentence({
  repositories,
  start,
}: {
  readonly repositories: ReadonlyArray<StartingRepository>;
  readonly start: string | null;
}) {
  return (
    <p>
      {startsFromParts(repositories, start).map((part) =>
        "branch" in part ? (
          <span key={part.branch} className="font-mono text-xs text-foreground">
            {part.branch}
          </span>
        ) : (
          part.text
        ),
      )}
    </p>
  );
}
