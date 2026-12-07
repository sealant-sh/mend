import * as fs from "node:fs";

import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { z } from "zod";

/**
 * bb installs this plugin from git with npm, which refuses pnpm's `catalog:` and `workspace:`, so
 * its manifest names versions outright. They must still be the catalog's, or the plugin builds
 * against something the rest of the repository does not.
 */
const Manifest = z.object({
  dependencies: z.record(z.string(), z.string()).default({}),
  devDependencies: z.record(z.string(), z.string()).default({}),
});
const Workspace = z.object({ catalog: z.record(z.string(), z.string()) });

const read = (relative: string) => fs.readFileSync(new URL(relative, import.meta.url), "utf8");

describe("the plugin's manifest", () => {
  const manifest = Manifest.parse(JSON.parse(read("../package.json")));
  const { catalog } = Workspace.parse(parse(read("../../../pnpm-workspace.yaml")));
  const named = { ...manifest.dependencies, ...manifest.devDependencies };

  it("names no version npm cannot install", () => {
    expect(Object.entries(named).filter(([, spec]) => /^(catalog|workspace):/u.test(spec))).toEqual(
      [],
    );
  });

  it("names every catalog package at the catalog's version", () => {
    const drifted = Object.entries(named)
      .filter(([name]) => name in catalog)
      .filter(([name, spec]) => catalog[name] !== spec)
      .map(([name, spec]) => `${name}: ${spec}, catalog ${String(catalog[name])}`);
    expect(drifted).toEqual([]);
  });
});
