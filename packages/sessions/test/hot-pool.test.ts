import type { FamilyWorkspaceImage } from "@mend/domain";
import { describe, expect, it } from "vitest";

import {
  hotFingerprint,
  type HotFingerprintInputs,
  isStandbyPlaceholderAnswer,
  standbyEpochOf,
} from "../src/hot-pool.ts";

/**
 * The default image before `bun` and `unzip` joined it, spelled out: the shared standby's golden
 * hash below must not move when the defaults do.
 */
const workspaceImage: FamilyWorkspaceImage = {
  mode: "family",
  os: "arch",
  packages: [
    "pnpm",
    "python",
    "uv",
    "mise",
    "github-cli",
    "lazygit",
    "bat",
    "curl",
    "jq",
    "ripgrep",
    "fd",
    "fzf",
    "starship",
    "zsh-autosuggestions",
    "zsh-syntax-highlighting",
    "zsh-history-substring-search",
    "direnv",
  ],
  shell: "zsh",
  services: { docker: true },
  screen: false,
};

/** The repositories a standby is laid out with, a directory each. */
const API = { id: "project-shop", name: "api" };
const WEB = { id: "repository-web", name: "web" };

const base: HotFingerprintInputs = {
  workspaceImage,
  applyDotfiles: true,
  inheritUserSkills: true,
  skills: [
    { id: "skill-user", name: "typescript", revision: 2 },
    { id: "skill-project", name: "review", revision: 1 },
  ],
  dotfiles: {
    repository: {
      url: "git@github.com:acme/dots.git",
      ref: null,
      subdirectory: "dots",
      manager: "stow",
      bootstrap: true,
    },
    snapshotSha: "abc123",
  },
  environmentRevision: 3,
  secretRevision: 1,
  clusterBindingRevision: 2,
  references: [
    { name: "effect", path: "/store/_references/effect" },
    { name: "drizzle", path: "/store/_references/drizzle" },
  ],
  mounts: [{ name: "notes", hostPath: "/home/u/notes", readOnly: true }],
  links: [{ name: "api", rootPath: "/store/api/worktrees" }],
};

const SHARED: { readonly layout: "shared" } = { layout: "shared" };
const PERSON: { readonly layout: "person"; readonly imageKey: string } = {
  layout: "person",
  imageKey: "digest:sha256:a\u0000docker",
};

// Keep base unchanged: the compatibility hash below describes its original create-time inputs.
const multiple: HotFingerprintInputs = {
  ...base,
  mounts: [...base.mounts, { name: "tools", hostPath: "/home/u/tools", readOnly: false }],
  links: [...base.links, { name: "web", rootPath: "/store/web/worktrees" }],
};

describe("hotFingerprint", () => {
  it("is stable across skill, reference, mount and link ordering in both layouts", () => {
    for (const standby of [SHARED, PERSON]) {
      const expected = hotFingerprint(multiple, standby);
      // Two distinct entries exercise every mount/link ordering combination.
      for (const mounts of [multiple.mounts, multiple.mounts.toReversed()])
        for (const links of [multiple.links, multiple.links.toReversed()])
          expect(
            hotFingerprint(
              {
                ...multiple,
                skills: multiple.skills.toReversed(),
                references: multiple.references.toReversed(),
                mounts,
                links,
              },
              standby,
            ),
          ).toBe(expected);
    }
  });

  it("changes when either mount or linked project changes in multi-entry inputs", () => {
    const variants: ReadonlyArray<HotFingerprintInputs> = [
      ...multiple.mounts.flatMap((mount) =>
        [
          { ...mount, name: `${mount.name}-renamed` },
          { ...mount, hostPath: `${mount.hostPath}-moved` },
          { ...mount, readOnly: !mount.readOnly },
        ].map((changed) => ({
          ...multiple,
          mounts: multiple.mounts.map((entry) => (entry.name === mount.name ? changed : entry)),
        })),
      ),
      ...multiple.links.flatMap((link) =>
        [
          { ...link, name: `${link.name}-renamed` },
          { ...link, rootPath: `${link.rootPath}-moved` },
        ].map((changed) => ({
          ...multiple,
          links: multiple.links.map((entry) => (entry.name === link.name ? changed : entry)),
        })),
      ),
    ];
    for (const standby of [SHARED, PERSON])
      for (const variant of variants)
        expect(hotFingerprint(variant, standby)).not.toBe(hotFingerprint(multiple, standby));
  });

  it("changes when any create-time input changes", () => {
    const variants: ReadonlyArray<HotFingerprintInputs> = [
      { ...base, environmentRevision: base.environmentRevision + 1 },
      { ...base, secretRevision: base.secretRevision + 1 },
      { ...base, clusterBindingRevision: base.clusterBindingRevision + 1 },
      { ...base, applyDotfiles: false },
      { ...base, inheritUserSkills: false },
      {
        ...base,
        skills: base.skills.map((skill) =>
          skill.id === "skill-project" ? { ...skill, revision: skill.revision + 1 } : skill,
        ),
      },
      { ...base, skills: base.skills.slice(1) },
      { ...base, dotfiles: { ...base.dotfiles, snapshotSha: "def456" } },
      // Every saved field of the repository decides what a workspace applies.
      ...(
        [
          { url: "git@github.com:acme/other-dots.git" },
          { ref: "laptop" },
          { subdirectory: null },
          { manager: "chezmoi" },
          { bootstrap: false },
        ] as const
      ).map(
        (change): HotFingerprintInputs => ({
          ...base,
          dotfiles: {
            ...base.dotfiles,
            repository:
              base.dotfiles.repository === null ? null : { ...base.dotfiles.repository, ...change },
          },
        }),
      ),
      {
        ...base,
        dotfiles: { repository: null, snapshotSha: base.dotfiles.snapshotSha },
      },
      {
        ...base,
        workspaceImage: {
          mode: "family",
          os: "nix",
          packages: [],
          shell: "bash",
          services: { docker: true },
          screen: false,
        },
      },
      { ...base, workspaceImage: { ...workspaceImage, screen: true } },
      { ...base, references: base.references.slice(1) },
      { ...base, repositories: [API, WEB] },
      { ...base, repositories: [API, { ...WEB, name: "site" }] },
      { ...base, repositories: [API, WEB, { id: "repository-sdk", name: "sdk" }] },
      {
        ...base,
        mounts: [{ name: "notes", hostPath: "/home/u/notes", readOnly: false }],
      },
    ];
    const seen = new Set([hotFingerprint(base, SHARED)]);
    for (const variant of variants) {
      const fingerprint = hotFingerprint(variant, SHARED);
      expect(seen.has(fingerprint)).toBe(false);
      seen.add(fingerprint);
    }
  });

  it("names the Access policy and Brokered secrets a standby holds, and leaves Standard out (§8.3)", () => {
    const standard = hotFingerprint(base, SHARED);
    expect(hotFingerprint({ ...base, accessPolicyHash: null, brokeredSecrets: null }, SHARED)).toBe(
      standard,
    );
    const restricted = hotFingerprint({ ...base, accessPolicyHash: "sha256:restricted" }, SHARED);
    expect(restricted).not.toBe(standard);
    expect(hotFingerprint({ ...base, accessPolicyHash: "sha256:other" }, SHARED)).not.toBe(
      restricted,
    );
    expect(hotFingerprint({ ...base, brokeredSecrets: "digest" }, SHARED)).not.toBe(standard);
    expect(hotFingerprint({ ...base, runtime: "host-vm" }, SHARED)).not.toBe(
      hotFingerprint({ ...base, runtime: "docker" }, SHARED),
    );
  });

  it("is unchanged for a shared standby, and names a person standby's layout and the image answer it booted on (docs/adr/0016)", () => {
    const person = hotFingerprint(base, {
      layout: "person",
      imageKey: "digest:sha256:a\u0000docker",
    });
    expect(person).not.toBe(hotFingerprint(base, SHARED));
    expect(
      hotFingerprint(base, { layout: "person", imageKey: "digest:sha256:b\u0000docker" }),
    ).not.toBe(person);
    // A shared standby warmed before per-person standbys is still claimed: its hash is the same.
    expect(hotFingerprint(base, SHARED)).toBe(
      "858de71759eb5f7d1af3c4d71ba15adb35a2a17c56c0fabb8fc6792c4f5a450f",
    );
  });

  it("leaves a person standby's dotfiles out: they are resolved at claim, so a change to them does not drain it (review of mend#596, N7)", () => {
    const person: { readonly layout: "person"; readonly imageKey: string } = {
      layout: "person",
      imageKey: "digest:sha256:a\u0000docker",
    };
    const changed: HotFingerprintInputs = {
      ...base,
      applyDotfiles: !base.applyDotfiles,
      dotfiles: { ...base.dotfiles, snapshotSha: "f".repeat(40) },
    };
    expect(hotFingerprint(changed, person)).toBe(hotFingerprint(base, person));
    expect(hotFingerprint(changed, SHARED)).not.toBe(hotFingerprint(base, SHARED));
  });

  it("changes when a linked project's root changes", () => {
    const relinked = hotFingerprint(
      {
        ...base,
        links: [{ name: "api", rootPath: "/store/api-fork/worktrees" }],
      },
      SHARED,
    );
    expect(relinked).not.toBe(hotFingerprint(base, SHARED));
  });
});

it("standbys distinguish automatic selection from each explicit runtime", () => {
  const automatic = hotFingerprint(base, SHARED);
  const docker = hotFingerprint({ ...base, runtime: "docker" }, SHARED);
  const boat = hotFingerprint({ ...base, runtime: "boat" }, SHARED);
  expect(new Set([automatic, docker, boat]).size).toBe(3);
  expect(hotFingerprint({ ...base, runtime: null }, SHARED)).toBe(automatic);
});

it("a Boat standby serves only launches that name its Boat account (SLNT-790)", () => {
  const boat = { ...base, runtime: "boat" as const };
  const server = hotFingerprint(boat, SHARED);
  expect(hotFingerprint({ ...boat, boatAccountId: null }, SHARED)).toBe(server);
  const acme = hotFingerprint({ ...boat, boatAccountId: "core-boat-acme" }, SHARED);
  const other = hotFingerprint({ ...boat, boatAccountId: "core-boat-other" }, SHARED);
  expect(new Set([server, acme, other]).size).toBe(3);
});

/** Where an answer was made: one daemon boot's first observation, under `epoch` and `launchId`. */
const at = (epoch: number, launchId: string | null) => ({
  epoch,
  launchId,
  bootId: "43031688",
  bootGeneration: 1,
  observation: 1,
  headN: null,
});

describe("a claimed standby's placeholder answers (SLNT-1044)", () => {
  const createdAt = new Date("2026-11-15T23:21:01.455Z");
  const placeholder = { launchId: "standby:acc0621a", epoch: standbyEpochOf(createdAt) };

  it("is an answer under the standby's own launch and synthetic epoch", () => {
    expect(placeholder.epoch).toBe(1_794_784_861_455);
    expect(isStandbyPlaceholderAnswer(at(placeholder.epoch, "standby:acc0621a"), placeholder)).toBe(
      true,
    );
    // An older daemon that does not stamp its launch: the epoch, a creation time in ms, says it.
    expect(isStandbyPlaceholderAnswer(at(placeholder.epoch, null), placeholder)).toBe(true);
  });

  it("is never an answer under the claim's epoch, another launch, or with no position", () => {
    expect(isStandbyPlaceholderAnswer(at(2, "standby:acc0621a"), placeholder)).toBe(false);
    expect(isStandbyPlaceholderAnswer(at(placeholder.epoch, "standby:other"), placeholder)).toBe(
      false,
    );
    expect(isStandbyPlaceholderAnswer(at(placeholder.epoch, "launch:x:1:y"), placeholder)).toBe(
      false,
    );
    expect(isStandbyPlaceholderAnswer(null, placeholder)).toBe(false);
    expect(isStandbyPlaceholderAnswer(undefined, placeholder)).toBe(false);
  });
});
