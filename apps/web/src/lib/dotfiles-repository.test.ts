import { DotfilesManager, type DotfilesRepository } from "@mend/domain";
import { describe, expect, it } from "vitest";

import {
  cloneRefusal,
  DOTFILES_MANAGER_OPTIONS,
  repositoryDraft,
  repositoryDraftDirty,
  repositoryFromDraft,
} from "./dotfiles-repository.ts";

const saved: DotfilesRepository = {
  url: "https://github.com/me/dots.git",
  ref: null,
  subdirectory: "dots",
  manager: "auto",
  bootstrap: true,
};

describe("repositoryDraft", () => {
  it("starts from the saved repository, manager included", () => {
    expect(repositoryDraft({ ...saved, manager: "copy" })).toEqual({
      url: "https://github.com/me/dots.git",
      ref: "",
      subdirectory: "dots",
      manager: "copy",
      bootstrap: true,
    });
  });

  it("starts empty with the defaults when none is saved", () => {
    expect(repositoryDraft(null)).toEqual({
      url: "",
      ref: "",
      subdirectory: "",
      manager: "auto",
      bootstrap: true,
    });
  });
});

describe("repositoryFromDraft", () => {
  it("sends the chosen manager", () => {
    expect(repositoryFromDraft({ ...repositoryDraft(saved), manager: "stow" })).toEqual({
      ...saved,
      manager: "stow",
    });
  });

  it("trims text and turns an empty branch or subdirectory into none", () => {
    expect(
      repositoryFromDraft({
        url: "  git@github.com:me/dots.git ",
        ref: "  ",
        subdirectory: "",
        manager: "chezmoi",
        bootstrap: false,
      }),
    ).toEqual({
      url: "git@github.com:me/dots.git",
      ref: null,
      subdirectory: null,
      manager: "chezmoi",
      bootstrap: false,
    });
  });

  it("clears the repository when the URL is empty", () => {
    expect(repositoryFromDraft({ ...repositoryDraft(saved), url: " " })).toBeNull();
  });
});

describe("repositoryDraftDirty", () => {
  it("is clean for the draft of what is saved", () => {
    expect(repositoryDraftDirty(saved, repositoryDraft(saved))).toBe(false);
    expect(repositoryDraftDirty(null, repositoryDraft(null))).toBe(false);
  });

  it("is dirty when only the manager changed", () => {
    expect(repositoryDraftDirty(saved, { ...repositoryDraft(saved), manager: "copy" })).toBe(true);
  });

  it("ignores whitespace the save would trim", () => {
    expect(repositoryDraftDirty(saved, { ...repositoryDraft(saved), subdirectory: " dots " })).toBe(
      false,
    );
  });

  it("is dirty when an emptied URL would clear a saved repository", () => {
    expect(repositoryDraftDirty(saved, { ...repositoryDraft(saved), url: "" })).toBe(true);
  });
});

describe("DOTFILES_MANAGER_OPTIONS", () => {
  it("offers every manager once, auto first", () => {
    expect(DOTFILES_MANAGER_OPTIONS.map((option) => option.value)).toEqual([
      "auto",
      "copy",
      "stow",
      "chezmoi",
    ]);
  });

  it("offers every manager the server accepts", () => {
    expect(DOTFILES_MANAGER_OPTIONS.map((option) => option.value).toSorted()).toEqual(
      DotfilesManager.literals.toSorted(),
    );
  });
});

describe("cloneRefusal", () => {
  it("says nothing was saved, quotes git without the server's prefix, and says what to check", () => {
    expect(
      cloneRefusal(
        "https://github.com/me/gone.git",
        "dotfiles clone of https://github.com/me/gone.git failed: fatal: could not read Username for 'https://github.com': terminal prompts disabled",
      ),
    ).toBe(
      "Mend couldn't clone https://github.com/me/gone.git, so it didn't save it. Git answered: fatal: could not read Username for 'https://github.com': terminal prompts disabled. Check the address, and that your Git key can read the repository.",
    );
  });

  it("doesn't send someone to check an address the host answered for, when it says to try again", () => {
    const refusal = cloneRefusal(
      "https://github.com/octocat/Hello-World.git",
      "dotfiles clone of https://github.com/octocat/Hello-World.git failed: GitHub answered the start of this read, then refused the rest because Mend sent no credential. The repository is public. GitHub sometimes refuses reads without a credential for a while. Try again in a few minutes, or save its SSH URL (git@host:owner/repo.git), which Mend clones as you, with your Mend key or your connected signer. (observed: fatal: could not read Username for 'https://github.com': terminal prompts disabled; fatal: expected flush after ref listing)",
    );
    expect(refusal).toMatch(
      /^Mend couldn't clone https:\/\/github\.com\/octocat\/Hello-World\.git, so it didn't save it\. Git answered: GitHub answered/,
    );
    expect(refusal).not.toContain("Check the address");
  });
});
