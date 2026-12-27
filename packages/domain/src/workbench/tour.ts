import { Schema } from "effect";

import { ChangeId, SessionId } from "../ids.ts";
import { Timestamp } from "../timestamp.ts";
import { RecordLink } from "./review-comment.ts";

/**
 * One stop of the composed review tour (plan §7.3): a place in the change
 * worth the reviewer's attention, with the narration that accompanies it.
 * Anchors are NEW-file line coordinates; null file = a cross-cutting stop
 * (architecture, a theme spanning files). Claims in the narration either
 * carry evidence links into the session record or stand as the model's
 * reading — the `grounded` flag states which, honestly.
 */
export class TourStop extends Schema.Class<TourStop>("TourStop")({
  title: Schema.String,
  /**
   * The repository of the worktree the stop is in (docs/adr/0032), by name; `file` is a path in it.
   * Absent in a worktree of one repository, and on a stop about several of them.
   */
  repository: Schema.optionalKey(Schema.String),
  file: Schema.NullOr(Schema.String),
  /** The region to circle, new-file coordinates; null = the whole file. */
  line: Schema.NullOr(Schema.Int),
  endLine: Schema.NullOr(Schema.Int),
  /** What to look at, why it matters, what the record shows. */
  narration: Schema.String,
  /** Links into the session record backing the narration's claims. */
  evidence: Schema.Array(RecordLink),
  /** True when every claim traces to the record; false marks inferred reading. */
  grounded: Schema.Boolean,
}) {}

/**
 * The composed tour: Mend read the diff and the record and wrote the guided
 * review — a summary of what the change is, how the session went about it,
 * and an ordered walk through the places that matter. Derivative content by
 * definition (plan §9.3): it links to evidence or labels itself inferred; it
 * never verdicts. One tour per change, replaced on recompose; in a worktree of several
 * repositories one tour covers them all, kept on the first one's change. `diffDigest`
 * (sha256 of the diff text it read: `diffTextAcross`) lets clients say "the change moved since
 * this tour" instead of guiding the user through a stale map.
 */
export class ChangeTour extends Schema.Class<ChangeTour>("ChangeTour")({
  id: Schema.String,
  changeId: ChangeId,
  /** Which conversation's record composed the tour; null after that session is deleted. */
  sessionId: Schema.NullOr(SessionId),
  summary: Schema.String,
  /** How the session approached the work, as the record shows it. */
  approach: Schema.NullOr(Schema.String),
  stops: Schema.Array(TourStop),
  diffDigest: Schema.String,
  createdAt: Timestamp,
}) {}

/**
 * The text whose digest says which diff something was written from. One repository's is its diff.
 * Across several (docs/adr/0032) it is every changed one's, each under its name, so a repository
 * that changed nothing never makes it another text.
 */
export const diffTextAcross = (
  parts: ReadonlyArray<{ readonly name: string | null; readonly diff: string }>,
): string => {
  const [only] = parts;
  if (parts.length === 1 && only !== undefined && only.name === null) return only.diff;
  return parts
    .filter(({ diff }) => diff !== "")
    .map(({ name, diff }) => `repository ${name ?? ""}\n${diff}`)
    .join("\n");
};
