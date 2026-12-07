import { readFileSync } from "node:fs";

import { Type } from "typebox";
import { Value } from "typebox/value";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

/**
 * `pi install` installs this package with npm, which refuses pnpm's `catalog:` and `workspace:`, so
 * its manifest names versions outright. They must still be the catalog's, or the extension builds
 * against something the rest of the repository does not.
 */
const Manifest = Type.Object({
  peerDependencies: Type.Record(Type.String(), Type.String()),
  devDependencies: Type.Record(Type.String(), Type.String()),
});
const Workspace = Type.Object({ catalog: Type.Record(Type.String(), Type.String()) });

const read = (relative: string): unknown => {
  const text = readFileSync(new URL(relative, import.meta.url), "utf8");
  return relative.endsWith(".json") ? JSON.parse(text) : parse(text);
};

describe("the extension's manifest", () => {
  const manifest = Value.Parse(Manifest, read("../package.json"));
  const { catalog } = Value.Parse(Workspace, read("../../../pnpm-workspace.yaml"));
  const named = { ...manifest.peerDependencies, ...manifest.devDependencies };

  it("names no version npm cannot install", () => {
    expect(Object.entries(named).filter(([, spec]) => /^(catalog|workspace):/u.test(spec))).toEqual(
      [],
    );
  });

  it("names every catalog package at the catalog's version", () => {
    const drifted = Object.entries(manifest.devDependencies)
      .filter(([name]) => name in catalog)
      .filter(([name, spec]) => catalog[name] !== spec)
      .map(([name, spec]) => `${name}: ${spec}, catalog ${String(catalog[name])}`);
    expect(drifted).toEqual([]);
  });

  it("leaves pi's own packages to pi: peers only, never dependencies", () => {
    const raw = read("../package.json");
    expect(typeof raw === "object" && raw !== null && "dependencies" in raw).toBe(false);
  });
});
