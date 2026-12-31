import { writeSheet } from "./sheet.ts";

/** After the suite: the contact sheet of every state it photographed. */
export default function globalTeardown(): void {
  const sheet = writeSheet();
  if (sheet !== null) process.stdout.write(`states: contact sheet at ${sheet}\n`);
}
