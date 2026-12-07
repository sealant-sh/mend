import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { EMBED_EXPIRED_MESSAGE, EMBED_READY_MESSAGE } from "#/lib/embed-grant";

/**
 * What the session page says to the tool that frames it (docs/adr/0031, "How a grant ends"):
 * exactly two messages, each only to the frame origin its row names and carrying nothing but its
 * type, and the page listens to none. This reads the page's own code, as the contract walk reads
 * the API: a new message, a `"*"` target or a listener changes what it finds, so it is decided in
 * review.
 */
const here = join(import.meta.dirname);
const sources = [
  ...readdirSync(here)
    .filter((name) => name.endsWith(".tsx") || (name.endsWith(".ts") && !name.endsWith(".test.ts")))
    .map((name) => join(here, name)),
  join(here, "../../lib/embed-grant.ts"),
  join(here, "../../lib/embed-open.ts"),
].map((path) => ({ path, text: readFileSync(path, "utf8") }));

describe("the embed page's messages", () => {
  it("are exactly ready and expired", () => {
    expect([EMBED_READY_MESSAGE, EMBED_EXPIRED_MESSAGE]).toEqual([
      "mend:embed-ready",
      "mend:embed-expired",
    ]);
    const posted = sources.flatMap(({ text }) =>
      [...text.matchAll(/tellTool\((\w+),/g)].map((match) => match[1]),
    );
    expect(new Set(posted)).toEqual(new Set(["EMBED_READY_MESSAGE", "EMBED_EXPIRED_MESSAGE"]));
  });

  it("go only through one sender, to the frame origin, never to every origin", () => {
    const calls = sources.flatMap(({ path, text }) =>
      [...text.matchAll(/postMessage\(([^)]*)\)/g)].map((match) => ({ path, args: match[1] })),
    );
    expect(calls).toEqual([
      {
        path: join(here, "embed-page.tsx"),
        args: "message, frameOrigin",
      },
    ]);
    for (const { text } of sources) expect(text).not.toMatch(/postMessage\([^)]*["'`]\*["'`]/);
  });

  it("are never listened for", () => {
    for (const { text } of sources) {
      expect(text).not.toMatch(/addEventListener\(\s*["']message["']/);
      expect(text).not.toMatch(/\bonmessage\s*=/);
    }
  });
});
