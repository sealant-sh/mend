import type { AgentInputQuestion } from "@mend/domain/workbench";
import { Option, Schema } from "effect";

import { decodeEach, isUnknownArray, tolerant } from "./wire.ts";

/** One answer an agent offers for a question; one without a label is dropped. */
const InputOptionWire = Schema.Struct({
  label: Schema.String,
  description: tolerant(Schema.String),
});
const optionsOf = decodeEach(Schema.decodeUnknownOption(InputOptionWire));

/** A question as Codex's `requestUserInput` and Claude's `AskUserQuestion` both write it. */
const InputQuestionWire = Schema.Struct({
  id: tolerant(Schema.String),
  header: tolerant(Schema.String),
  question: Schema.String,
  options: Schema.optionalKey(Schema.Unknown),
  multiSelect: tolerant(Schema.Boolean),
});
const decodeQuestion = Schema.decodeUnknownOption(InputQuestionWire);

/**
 * The questions in an agent's `questions` list, in order. A question without text is dropped, and
 * so is one `idOf` gives no id. Null when `questions` is not a list.
 */
export const inputQuestionsOf = (
  questions: unknown,
  idOf: (id: string | undefined, index: number) => string | null,
): ReadonlyArray<AgentInputQuestion> | null => {
  if (!isUnknownArray(questions)) return null;
  return questions.flatMap((entry, index): ReadonlyArray<AgentInputQuestion> => {
    const question = Option.getOrNull(decodeQuestion(entry));
    const id = question === null ? null : idOf(question.id, index);
    if (question === null || id === null) return [];
    return [
      {
        id,
        header: question.header ?? null,
        question: question.question,
        options: optionsOf(question.options).map((option) => ({
          label: option.label,
          description: option.description ?? null,
        })),
        multiSelect: question.multiSelect === true,
      },
    ];
  });
};
