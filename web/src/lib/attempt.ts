/**
 * One start of a session from the composer: the operation ids it is sent under
 * (docs/blood-api.md, "Operation ids"), what it was made for, and the session once the server made
 * it. Sent again unchanged, it goes under the same ids, so the server acts once. Changed, it gets
 * new ids for what changed: the server answers an old id with what it first made, so an edited
 * prompt sent under it would be answered with the first turn and the edit lost.
 */

export interface StartInput {
  readonly project: string;
  readonly agent: string;
  readonly model: string;
  readonly effort: string;
  readonly text: string;
}

export interface Attempt {
  readonly create: string;
  readonly prompt: string;
  readonly session: string | null;
  /** What the ids were made for: the session's `create`, and the prompt's. */
  readonly made: StartInput;
}

/**
 * The attempt to send for `input`, after `prev` (null for a first try). Before the session is made,
 * a change of project, agent, model, effort or text is another session: new ids for both. Once it
 * is made, its project, agent, model and effort are fixed, and a change of text is another prompt:
 * a new prompt id.
 */
export const nextAttempt = (prev: Attempt | null, input: StartInput, newId: () => string): Attempt => {
  if (prev === null) return { create: newId(), prompt: newId(), session: null, made: input };
  if (prev.session === null) {
    const same =
      prev.made.project === input.project &&
      prev.made.agent === input.agent &&
      prev.made.model === input.model &&
      prev.made.effort === input.effort &&
      prev.made.text === input.text;
    return same ? prev : { create: newId(), prompt: newId(), session: null, made: input };
  }
  return prev.made.text === input.text ? prev : { ...prev, prompt: newId(), made: { ...prev.made, text: input.text } };
};
