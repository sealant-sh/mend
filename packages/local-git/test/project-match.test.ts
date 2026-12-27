import { describe, expect, it } from "vitest";

import { checkoutProjectOf, matchProjectByCwd, normalizeRemoteUrl } from "../src/project-match.ts";

describe("normalizeRemoteUrl", () => {
  it("reduces every spelling of a remote to host/owner/name", () => {
    for (const raw of [
      "https://github.com/sealant-sh/mend",
      "https://github.com/sealant-sh/mend.git",
      "git@github.com:sealant-sh/mend.git",
      "ssh://git@github.com/sealant-sh/mend.git",
      "ssh://git@github.com:22/Sealant-sh/Mend/",
    ]) {
      expect(normalizeRemoteUrl(raw)).toBe("github.com/sealant-sh/mend");
    }
  });

  it("leaves local paths and nothing alone", () => {
    expect(normalizeRemoteUrl("/home/yiannis/dots")).toBeNull();
    expect(normalizeRemoteUrl(null)).toBeNull();
    expect(normalizeRemoteUrl("  ")).toBeNull();
  });
});

describe("matchProjectByCwd", () => {
  const projects = [
    { name: "mend", originUrl: "https://github.com/sealant-sh/mend" },
    { name: "dots", originUrl: "/home/yiannis/dots" },
    { name: "mend-fork", originUrl: "git@github.com:someone/mend.git" },
  ];

  it("matches a GitHub-adopted project from any clone of the same remote", () => {
    expect(
      matchProjectByCwd(projects, {
        cwd: "/home/yiannis/Developer/OSS/Sealant/Mend/apps/cli",
        repoRoot: "/home/yiannis/Developer/OSS/Sealant/Mend",
        originUrl: "git@github.com:sealant-sh/mend.git",
      })?.name,
    ).toBe("mend");
  });

  it("prefers the path it was adopted from, including subdirectories", () => {
    expect(
      matchProjectByCwd(projects, {
        cwd: "/home/yiannis/dots/zsh",
        repoRoot: "/home/yiannis/dots",
        originUrl: "git@github.com:ypanagidis/dots.git",
      })?.name,
    ).toBe("dots");
    expect(
      matchProjectByCwd(projects, {
        cwd: "/home/yiannis/dotsfiles",
        repoRoot: null,
        originUrl: null,
      }),
    ).toBeUndefined();
  });

  it("falls back to the repository root's normalized name, case-insensitively", () => {
    expect(
      matchProjectByCwd(projects, {
        cwd: "/tmp/Mend/packages/api",
        repoRoot: "/tmp/Mend",
        originUrl: null,
      })?.name,
    ).toBe("mend");
    expect(
      matchProjectByCwd(projects, { cwd: "/tmp/Other", repoRoot: null, originUrl: null }),
    ).toBeUndefined();
  });
});

describe("a project of several repositories", () => {
  const web = {
    id: "shop-web",
    originUrl: "git@gitlab.com:acme/web.git",
    defaultBranch: "trunk",
  };
  const shop = {
    name: "shop",
    originUrl: "https://github.com/acme/api",
    defaultBranch: "main",
    laterRepositories: [web],
  };
  const checkout = { top: "/home/a/web", originUrl: "https://gitlab.com/acme/web" };
  const facts = { cwd: checkout.top, repoRoot: checkout.top, originUrl: checkout.originUrl };

  it("is found from a checkout of any of them, unless another project starts with it", () => {
    expect(matchProjectByCwd([shop], facts)).toBe(shop);
    const own = { name: "web", originUrl: checkout.originUrl, defaultBranch: "main" };
    expect(matchProjectByCwd([shop, own], facts)).toBe(own);
  });

  it("takes a handoff as the repository the checkout is of", () => {
    const seen = { originUrl: web.originUrl, defaultBranch: "trunk", repositoryId: "shop-web" };
    expect(checkoutProjectOf([shop], null, checkout)).toMatchObject({
      kind: "project",
      project: { name: "shop", ...seen },
    });
    const own = { name: "web", originUrl: checkout.originUrl, defaultBranch: "main" };
    expect(checkoutProjectOf([own, shop], "shop", checkout)).toMatchObject({
      kind: "project",
      project: { name: "shop", ...seen },
    });
    expect(
      checkoutProjectOf([shop], "shop", { top: "/home/a/x", originUrl: "https://github.com/a/x" }),
    ).toMatchObject({ kind: "refused", words: expect.stringContaining("shop's is https") });
  });
});

describe("checkoutProjectOf", () => {
  const projects = [
    { name: "mend", originUrl: "https://github.com/sealant-sh/mend" },
    { name: "other", originUrl: "https://github.com/someone/other" },
  ];

  it("hands a clone of an adopted project's origin off into it", () => {
    expect(
      checkoutProjectOf(projects, null, {
        top: "/home/a/Mend",
        originUrl: "git@github.com:sealant-sh/mend.git",
      }),
    ).toEqual({ kind: "project", project: projects[0] });
  });

  it("refuses a project matched by name whose origin is another repository", () => {
    const matched = checkoutProjectOf(projects, null, {
      top: "/home/a/mend",
      originUrl: "git@github.com:someone/mend.git",
    });
    expect(matched.kind).toBe("refused");
  });

  it("refuses a named project that does not exist, and finds none for an unknown checkout", () => {
    expect(checkoutProjectOf(projects, "nope", { top: "/x", originUrl: null }).kind).toBe(
      "refused",
    );
    expect(
      checkoutProjectOf(projects, null, {
        top: "/home/a/third",
        originUrl: "https://github.com/x/third",
      }),
    ).toEqual({ kind: "none" });
  });
});
