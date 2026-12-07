import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { checkoutPlaceOf, checkoutStandingOf } from "./checkout-read.ts";

const made: Array<string> = [];
afterEach(() => {
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const git = (cwd: string, ...args: ReadonlyArray<string>) =>
  execFileSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@t.invalid", "-c", "commit.gpgsign=false", ...args],
    { cwd },
  ).toString();

const repo = (): string => {
  const top = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mend-checkout-read-")));
  made.push(top);
  git(top, "init", "-q", "-b", "main");
  git(top, "config", "maintenance.auto", "false");
  fs.writeFileSync(path.join(top, "a.txt"), "a\n");
  git(top, "add", "-A");
  git(top, "commit", "-q", "-m", "one");
  return top;
};

describe("reading a checkout for the live copy", () => {
  it("finds the checkout's top and git directory from a folder inside it", async () => {
    const top = repo();
    fs.mkdirSync(path.join(top, "deep", "er"), { recursive: true });
    expect(await checkoutPlaceOf(path.join(top, "deep", "er"))).toEqual({
      _tag: "checkout",
      top,
      gitDir: path.join(top, ".git"),
    });
    const plain = fs.mkdtempSync(path.join(os.tmpdir(), "mend-plain-"));
    made.push(plain);
    expect((await checkoutPlaceOf(plain))._tag).toBe("not-a-checkout");
  });

  it("names a linked worktree's own git directory, not ./.git", async () => {
    const top = repo();
    const linked = path.join(top, "..", `${path.basename(top)}-linked`);
    made.push(linked);
    git(top, "worktree", "add", "-q", linked);
    const place = await checkoutPlaceOf(linked);
    expect(place).toMatchObject({ _tag: "checkout", top: fs.realpathSync(linked) });
    expect(place._tag === "checkout" && place.gitDir).toContain(path.join(".git", "worktrees"));
  });

  it("says clean at HEAD, then not clean, without running the checkout's clean filter", async () => {
    const top = repo();
    const head = git(top, "rev-parse", "HEAD").trim();
    expect(await checkoutStandingOf(top)).toEqual({ head, clean: true });

    // A filter that would leave a mark if git ran it, on a file whose stat no longer matches.
    const mark = path.join(top, "..", `${path.basename(top)}-filter-ran`);
    made.push(mark);
    git(top, "config", "filter.mark.clean", `touch ${mark}; cat`);
    fs.writeFileSync(path.join(top, ".gitattributes"), "*.txt filter=mark\n");
    // The same size as before: git has to hash it, through the filter if it ran filters.
    fs.writeFileSync(path.join(top, "a.txt"), "b\n");
    expect(await checkoutStandingOf(top)).toEqual({ head, clean: false });
    expect(fs.existsSync(mark)).toBe(false);
  });
});
