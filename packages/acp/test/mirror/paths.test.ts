import { describe, expect, it } from "@effect/vitest";
import * as fc from "fast-check";

import { caseKey, MAX_PATH_BYTES, pathRefusal } from "../../src/mirror/paths.ts";

const SEED = 1595;

/** A segment a path may hold: no slash, backslash or NUL, not `.`, `..` or `.git`. */
const plainSegment = fc
  .string({ minLength: 1, maxLength: 12, unit: "grapheme" })
  .filter(
    (segment) =>
      !segment.includes("/") &&
      !segment.includes("\\") &&
      !segment.includes("\u0000") &&
      segment !== "." &&
      segment !== ".." &&
      segment.replace(/[‌-‏‪-‮⁪-⁯﻿]/gu, "").toLowerCase() !== ".git",
  );

const plainPath = fc
  .array(plainSegment, { minLength: 1, maxLength: 6 })
  .map((segments) => segments.join("/"));

const bytes = (text: string) => new TextEncoder().encode(text).byteLength;

/** Any casing of `.git`, with HFS+'s ignored code points sprinkled in. */
const gitSpelling = fc
  .tuple(
    fc.array(fc.boolean(), { minLength: 4, maxLength: 4 }),
    fc.option(fc.constantFrom("‌", "‍", "﻿"), { nil: undefined }),
  )
  .map(([upper, ignored]) => {
    const letters = [".", "g", "i", "t"].map((letter, at) =>
      upper[at] === true ? letter.toUpperCase() : letter,
    );
    return ignored === undefined
      ? letters.join("")
      : `${letters.slice(0, 2).join("")}${ignored}${letters.slice(2).join("")}`;
  });

describe("which paths the copy writes", () => {
  it("accepts every relative path of plain segments within the length limit", () => {
    fc.assert(
      fc.property(plainPath, (path) => {
        expect(pathRefusal(path)).toBe(bytes(path) > MAX_PATH_BYTES ? "too-long" : null);
      }),
      { seed: SEED },
    );
  });

  it("refuses a path with a `.git` segment in any case, wherever it sits", () => {
    fc.assert(
      fc.property(plainPath, gitSpelling, plainPath, fc.boolean(), (before, git, after, last) => {
        const path = last ? `${before}/${git}` : `${before}/${git}/${after}`;
        expect(pathRefusal(path)).toBe("git");
      }),
      { seed: SEED },
    );
  });

  it("refuses an empty, `.` or `..` segment, a leading slash, a backslash and a NUL", () => {
    fc.assert(
      fc.property(
        plainPath,
        plainPath,
        fc.constantFrom(["", "empty-segment"], [".", "dot-segment"], ["..", "dot-segment"]),
        (before, after, [segment, refusal]) => {
          expect(pathRefusal(`${before}/${segment}/${after}`)).toBe(refusal);
        },
      ),
      { seed: SEED },
    );
    fc.assert(
      fc.property(
        plainPath,
        fc.nat({ max: 20 }),
        fc.constantFrom("\\", "\u0000"),
        (path, at, bad) => {
          const cut = Math.min(at, path.length);
          expect(pathRefusal(`${path.slice(0, cut)}${bad}${path.slice(cut)}`)).toBe(
            bad === "\\" ? "backslash" : "nul",
          );
        },
      ),
      { seed: SEED },
    );
    fc.assert(
      fc.property(plainPath, (path) => {
        expect(pathRefusal(`/${path}`)).toBe("absolute");
        expect(pathRefusal(`${path}/`)).toBe("empty-segment");
      }),
      { seed: SEED },
    );
    expect(pathRefusal("")).toBe("empty");
  });

  it("counts the limit in UTF-8 bytes, not characters", () => {
    const at = "é".repeat(MAX_PATH_BYTES / 2);
    expect(pathRefusal(at)).toBeNull();
    expect(pathRefusal(`${at}e`)).toBe("too-long");
  });

  it("gives two names that differ only by case the same key, and different names different keys", () => {
    fc.assert(
      // ASCII: full Unicode case mapping is not one to one ("ß" upper-cases to "SS").
      fc.property(fc.stringMatching(/^[A-Za-z0-9._-]{1,24}$/), (path) => {
        expect(caseKey(path.toUpperCase())).toBe(caseKey(path.toLowerCase()));
      }),
      { seed: SEED },
    );
    expect(caseKey("a.md")).not.toBe(caseKey("b.md"));
  });
});
