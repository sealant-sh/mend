import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  type LoadedImage,
  loadedImageReference,
  loadedImagesLedgerPath,
  readLoadedImages,
  supersededLoadedImages,
  writeLoadedImages,
} from "./loaded-images.ts";

const digest = (char: string): string => `sha256:${char.repeat(64)}`;

const image = (char: string, runs: Record<string, number>): LoadedImage => ({
  digest: digest(char),
  imageId: digest(char === "f" ? "e" : "f"),
  reference: `mend-node/n-0123456789abcdef/sealant-workspace-custom:plan-${char}`,
  lastRunByProject: runs,
});

const tempDirs: Array<string> = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("loaded images", () => {
  it("names an image as Mend's, this pairing's, and by the server's repository, tag and digest", () => {
    expect(
      loadedImageReference({
        nodeStateRoot: "/state/n-0123456789abcdef",
        digest: `sha256:a6520d2e8c03${"0".repeat(52)}`,
        repository: "registry.example.com:5000/sealant-workspace-custom",
        tag: "plan-8672b8b86089",
      }),
    ).toBe("mend-node/n-0123456789abcdef/sealant-workspace-custom:plan-8672b8b86089-a6520d2e8c03");
    // No repository or tag from the server: still a valid, recognisable Docker reference.
    expect(
      loadedImageReference({
        nodeStateRoot: "/state/n-0123456789abcdef",
        digest: digest("b"),
        repository: undefined,
        tag: "bad tag!",
      }),
    ).toBe("mend-node/n-0123456789abcdef/workspace:bad-tag-bbbbbbbbbbbb");
  });

  it("keeps each project's most recently run image, and any image that never ran", () => {
    const old = image("a", { p1: 1 });
    const shared = image("b", { p1: 2, p2: 2 });
    const newest = image("c", { p1: 3 });
    const neverRan = image("d", {});
    expect(supersededLoadedImages([old, shared, newest, neverRan])).toEqual([old]);
    // p2 moves on: the image p1 and p2 shared now goes too.
    const p2Next = image("e", { p2: 4 });
    expect(supersededLoadedImages([old, shared, newest, neverRan, p2Next])).toEqual([old, shared]);
  });

  it("round-trips the ledger and ignores entries that are not the node's own", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mend-loaded-images-"));
    tempDirs.push(root);
    const ledger = loadedImagesLedgerPath(path.join(root, "n-0123456789abcdef"));
    expect(readLoadedImages(ledger)).toEqual([]);
    const kept = image("a", { p1: 1 });
    writeLoadedImages(ledger, [kept]);
    expect(fs.statSync(ledger).mode & 0o777).toBe(0o600);
    expect(readLoadedImages(ledger)).toEqual([kept]);

    fs.writeFileSync(
      ledger,
      JSON.stringify({
        version: 1,
        images: [
          kept,
          { ...kept, digest: digest("b"), reference: "alpine:3.20" },
          { ...kept, digest: digest("c"), reference: "mend-node/x@sha256:abc" },
        ],
      }),
    );
    expect(readLoadedImages(ledger)).toEqual([kept]);
  });
});
