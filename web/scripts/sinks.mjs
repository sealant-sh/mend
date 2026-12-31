#!/usr/bin/env node
// Text from agents, repositories, terminals and people reaches the page only as text. No source of
// the console or its kit may write HTML or run a string as code: the content policy's Trusted
// Types refuse it in the browser, and this refuses it before it is built.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

/** What no source may hold, and why. */
export const SINKS = [
  [/dangerouslySetInnerHTML/, "renders a string as HTML"],
  [/\.(innerHTML|outerHTML)\s*=/, "writes a string as HTML"],
  [/insertAdjacentHTML|createContextualFragment|document\.write/, "writes a string as HTML"],
  [/new\s+DOMParser|parseFromString/, "parses a string as HTML"],
  [/\beval\s*\(|new\s+Function\s*\(/, "runs a string as code"],
  [/srcdoc\s*=/, "puts a string in a frame as HTML"],
];

const filesOf = (dir) =>
  readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    return statSync(full).isDirectory() ? filesOf(full) : /\.(ts|tsx|js|mjs)$/.test(name) ? [full] : [];
  });

/** Each place `text` holds a sink: its line, and why it is refused. */
export const sinksIn = (text) => {
  const found = [];
  text.split("\n").forEach((line, i) => {
    for (const [pattern, why] of SINKS) if (pattern.test(line)) found.push({ line: i + 1, why });
  });
  return found;
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = fileURLToPath(new URL("..", import.meta.url));
  let bad = 0;
  for (const file of [...filesOf(join(root, "src")), ...filesOf(join(root, "ui", "src"))]) {
    for (const { line, why } of sinksIn(readFileSync(file, "utf8"))) {
      process.stderr.write(`sinks: ${relative(root, file)}:${line} ${why}: show untrusted text as React text, never as HTML\n`);
      bad += 1;
    }
  }
  if (bad > 0) process.exit(1);
  process.stdout.write("sinks: no source writes HTML or runs a string as code\n");
}
