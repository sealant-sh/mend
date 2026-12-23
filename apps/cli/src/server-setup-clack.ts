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

/**
 * Text wrapped at word boundaries to `width` columns: Clack draws a log line or a question as it
 * is given, and the terminal would break it mid-word, off the rail. An indented line keeps its
 * indent on the lines it wraps onto.
 */
export const wrapped = (text: string, width: number): ReadonlyArray<string> =>
  text.split("\n").flatMap((line) => {
    const indent = /^ */.exec(line)?.[0] ?? "";
    const words = line.slice(indent.length).split(" ");
    const lines: Array<string> = [];
    let current = indent;
    for (const word of words) {
      if (current.trim() !== "" && current.length + 1 + word.length > width) {
        lines.push(current);
        current = `${indent}${word}`;
      } else current = current.trim() === "" ? `${indent}${word}` : `${current} ${word}`;
    }
    lines.push(current);
    return lines;
  });

/** The rail and its gap take three columns before the text. */
const RAIL = 3;

export const clackGuideUi = (options: ClackGuideOptions = {}): GuideUi => {
  const streams = {
    ...(options.input === undefined ? {} : { input: options.input }),
    ...(options.output === undefined ? {} : { output: options.output }),
  };
  const output = options.output ?? process.stdout;
  const width = (): number =>
    Math.max(
      20,
      ("columns" in output && typeof output.columns === "number" ? output.columns : 80) - RAIL,
    );
  const clean = options.redact ?? ((text: string) => text);
  /** Redact each line on its own so a URL with no path cannot swallow an email on a later line. */
  const cleanLines = (text: string): string => text.split("\n").map(clean).join("\n");
  /** Lines for the rail: Clack puts the rail before each. */
  const onRail = (text: string): Array<string> => [...wrapped(cleanLines(text), width())];
  /** A question: the lines it wraps onto sit under its first word. */
  const asked = (text: string): string =>
    wrapped(cleanLines(text), width()).join(`\n${" ".repeat(RAIL)}`);
  return {
    intro: (title) => clack.intro(clean(title), streams),
    outro: (message) => clack.outro(clean(message), streams),
    cancel: (message) => clack.cancel(clean(message), streams),
    note: (title, lines) => clack.note(lines.map(clean).join("\n"), clean(title), streams),
    message: (text) => clack.log.message(onRail(text), streams),
    info: (text) => clack.log.info(onRail(text).join("\n"), streams),
    warn: (text) => clack.log.warn(onRail(text).join("\n"), streams),
    select: async (question, choices, initial) => {
      // Clack picks by value; the index keeps any value the guide offers comparable.
      const picked = await clack.select<number>({
        ...streams,
        message: asked(question),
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
    multiselect: async (question, choices, initial) => {
      const picked = await clack.multiselect<number>({
        ...streams,
        message: asked(question),
        options: choices.map((choice, index) => ({
          value: index,
          label: clean(choice.label),
          ...(choice.hint === undefined ? {} : { hint: clean(choice.hint) }),
        })),
        initialValues: [...initial],
        required: false,
      });
      if (clack.isCancel(picked)) return null;
      return picked.flatMap((index) => {
        const choice = choices[index];
        return choice === undefined ? [] : [choice.value];
      });
    },
    confirm: async (question, initial) => {
      const given = await clack.confirm({
        ...streams,
        message: asked(question),
        initialValue: initial,
      });
      return clack.isCancel(given) ? null : given;
    },
    text: async (question, { preferred, validate }) => {
      const given = await clack.text({
        ...streams,
        message: asked(question),
        ...(preferred === undefined ? {} : { placeholder: preferred, defaultValue: preferred }),
        validate: (value) => validate(value ?? ""),
      });
      return clack.isCancel(given) ? null : given;
    },
    password: async (question, { validate }) => {
      const given = await clack.password({
        ...streams,
        message: asked(question),
        validate: (value) => validate(value ?? ""),
      });
      return clack.isCancel(given) ? null : given;
    },
  };
};
