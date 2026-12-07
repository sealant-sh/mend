import { describe, expect, it } from "vitest";

import {
  embedAttempted,
  embedGrantOf,
  isEmbedAttempt,
  repeatsAuthorization,
} from "./embed-credential.ts";

/** An embed grant's credential on the wire (docs/adr/0031): what counts as one, and what reads. */
const GRANT = `meg_${"B".repeat(43)}`;

describe("an attempt at an embed grant", () => {
  it.each([
    ["the well-formed bearer", `Bearer ${GRANT}`],
    ["a lowercase scheme", `bearer ${GRANT}`],
    ["an uppercase scheme", `BEARER ${GRANT}`],
    ["a tab after the scheme", `Bearer\t${GRANT}`],
    ["two spaces", `Bearer  ${GRANT}`],
    ["no space", `Bearer${GRANT}`],
    ["leading whitespace", ` Bearer ${GRANT}`],
    ["trailing whitespace", `Bearer ${GRANT} `],
    ["an expired or unknown grant", "Bearer meg_x"],
    ["the prefix alone", "Bearer meg_"],
    ["an uppercase prefix", `Bearer MEG_${"B".repeat(43)}`],
    ["no scheme", GRANT],
    ["a second value joined after another", `Bearer mak_a_b, Bearer ${GRANT}`],
  ])("counts %s", (_name, value) => {
    expect(isEmbedAttempt(value)).toBe(true);
    expect(embedAttempted(new Headers({ authorization: value }))).toBe(true);
    expect(embedAttempted({ authorization: value })).toBe(true);
  });

  it("counts a grant in any of several header values", () => {
    expect(isEmbedAttempt(["Bearer mak_a_b", `Bearer ${GRANT}`])).toBe(true);
  });

  it.each([
    ["no header", undefined],
    ["an empty header", ""],
    ["a session token", "Bearer 3f9a1c2b7e"],
    ["an access key whose secret holds the letters", "Bearer mak_id_abcmeg_def"],
    ["a device token", "Bearer mdt_abc"],
    ["basic credentials", "Basic dXNlcjpwYXNz"],
  ])("does not count %s", (_name, value) => {
    expect(isEmbedAttempt(value)).toBe(false);
  });
});

describe("reading a grant", () => {
  it("reads only the one strict shape", () => {
    expect(embedGrantOf(`Bearer ${GRANT}`)).toBe(GRANT);
    expect(embedGrantOf(`bearer ${GRANT}`)).toBe(GRANT);
  });

  it.each([
    `Bearer\t${GRANT}`,
    `Bearer  ${GRANT}`,
    `Bearer${GRANT}`,
    ` Bearer ${GRANT}`,
    `Bearer ${GRANT} `,
    `Bearer ${GRANT}x`,
    "Bearer meg_short",
    GRANT,
    `Bearer mak_a_b, Bearer ${GRANT}`,
  ])("refuses %j", (value) => {
    expect(embedGrantOf(value)).toBeNull();
  });

  it("refuses two header values", () => {
    expect(embedGrantOf([`Bearer ${GRANT}`, `Bearer ${GRANT}`])).toBeNull();
  });
});

describe("a repeated Authorization", () => {
  it("is seen in a raw header list in any case and either order", () => {
    expect(
      repeatsAuthorization(["Authorization", "Bearer meg_x", "authorization", "Bearer a"]),
    ).toBe(true);
    expect(
      repeatsAuthorization(["authorization", "Bearer a", "AUTHORIZATION", "Bearer meg_x"]),
    ).toBe(true);
    expect(repeatsAuthorization(["authorization", "Bearer a", "cookie", "a=b"])).toBe(false);
    expect(repeatsAuthorization([])).toBe(false);
  });
});
