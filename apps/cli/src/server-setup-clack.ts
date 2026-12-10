import type { Readable, Writable } from "node:stream";

import * as clack from "@clack/prompts";

import type { GuideUi } from "./server-setup-guide.ts";

/**
 * The guided `mend server setup` drawn with Clack: choices picked with the arrow keys, a Yes / No
 * toggle, typed answers checked as they are typed, and notes in a box, all along one rail. Clack
 * draws in the terminal's own sixteen colours, so it follows whatever theme the terminal has.
 * The questions, their order and the flags they become are the guide's (server-setup-guide.ts).
 */

export interface ClackGuideOptions {
  /** Where keys are read; standard input when absent. */
  readonly input?: Readable;
  /** Where the prompts are drawn; standard output when absent. */
  readonly output?: Writable;
  /** Applied to every text drawn: setup's own redaction of credentials. */
  readonly redact?: (text: string) => string;
}

export const clackGuideUi = (options: ClackGuideOptions = {}): GuideUi => {
  const streams = {
    ...(options.input === undefined ? {} : { input: options.input }),
    ...(options.output === undefined ? {} : { output: options.output }),
  };
  const clean = options.redact ?? ((text: string) => text);
  return {
    intro: (title) => clack.intro(clean(title), streams),
    outro: (message) => clack.outro(clean(message), streams),
    cancel: (message) => clack.cancel(clean(message), streams),
    note: (title, lines) => clack.note(clean(lines.join("\n")), clean(title), streams),
    message: (text) => clack.log.message(clean(text), streams),
    info: (text) => clack.log.info(clean(text), streams),
    warn: (text) => clack.log.warn(clean(text), streams),
    select: async (question, choices, initial) => {
      // Clack picks by value; the index keeps any value the guide offers comparable.
      const picked = await clack.select<number>({
        ...streams,
        message: clean(question),
        options: choices.map((choice, index) => ({
          value: index,
          label: clean(choice.label),
          ...(choice.hint === undefined ? {} : { hint: clean(choice.hint) }),
        })),
        initialValue: initial,
      });
      if (clack.isCancel(picked)) return null;
      const choice = choices[picked];
      return choice === undefined ? null : choice.value;
    },
    confirm: async (question, initial) => {
      const given = await clack.confirm({
        ...streams,
        message: clean(question),
        initialValue: initial,
      });
      return clack.isCancel(given) ? null : given;
    },
    text: async (question, { preferred, validate }) => {
      const given = await clack.text({
        ...streams,
        message: clean(question),
        ...(preferred === undefined ? {} : { placeholder: preferred, defaultValue: preferred }),
        validate: (value) => validate(value ?? ""),
      });
      return clack.isCancel(given) ? null : given;
    },
  };
};
