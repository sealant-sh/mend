/**
 * A `mend` executable for tests: a small Node script written into a fresh folder that tests put on
 * `PATH`. It records the arguments it was given and answers as the script it was handed says.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export interface FakeMend {
  /** A `PATH` holding only this `mend`. */
  readonly path: string;
  /** The arguments of every run, in order. */
  readonly runs: () => ReadonlyArray<ReadonlyArray<string>>;
  readonly remove: () => void;
}

/** What one run answers. */
export interface FakeAnswer {
  readonly stdout?: string;
  readonly stderr?: string;
  readonly code?: number;
}

/** `answer` is the body of a function `(args) => FakeAnswer`, run inside the fake. */
export const fakeMend = (answer: string): FakeMend => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bb-plugin-mend-"));
  const log = path.join(dir, "runs.jsonl");
  const script = `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");
const answer = ((args) => { ${answer} })(args);
if (answer.stdout) process.stdout.write(answer.stdout);
if (answer.stderr) process.stderr.write(answer.stderr);
process.exitCode = answer.code ?? 0;
`;
  const bin = path.join(dir, "mend");
  fs.writeFileSync(bin, script, { mode: 0o755 });
  return {
    path: dir,
    runs: () =>
      fs.existsSync(log)
        ? fs
            .readFileSync(log, "utf8")
            .trim()
            .split("\n")
            .map((line): ReadonlyArray<string> => {
              const parsed: unknown = JSON.parse(line);
              return Array.isArray(parsed) ? parsed.map(String) : [];
            })
        : [],
    remove: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
};
