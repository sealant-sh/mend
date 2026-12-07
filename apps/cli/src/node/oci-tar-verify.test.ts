import * as crypto from "node:crypto";

import { describe, expect, it } from "vitest";

import { createTarDigestVerifier } from "./oci-tar-verify.ts";

const makeTarEntry = (name: string, content: Buffer): Buffer => {
  const header = Buffer.alloc(512, 0);
  header.write(name, 0, Math.min(name.length, 100), "utf8");
  header.write("0000644\0", 100, 8, "utf8");
  header.write("0000000\0", 108, 8, "utf8");
  header.write("0000000\0", 116, 8, "utf8");
  header.write(`${content.byteLength.toString(8).padStart(11, "0")}\0`, 124, 12, "utf8");
  header.write("00000000000\0", 136, 12, "utf8");
  header.fill(0x20, 148, 156);
  header[156] = 0x30; // '0' regular file
  header.write("ustar\0", 257, 6, "utf8");
  header.write("00", 263, 2, "utf8");
  let chksum = 0;
  for (let i = 0; i < 512; i += 1) chksum += header[i] ?? 0;
  header.write(`${chksum.toString(8).padStart(6, "0")}\0 `, 148, 8, "utf8");

  const padLen = (512 - (content.byteLength % 512)) % 512;
  return Buffer.concat([header, content, Buffer.alloc(padLen, 0)]);
};

const makeTar = (entries: ReadonlyArray<readonly [string, Buffer]>): Buffer =>
  Buffer.concat([...entries.map(([n, b]) => makeTarEntry(n, b)), Buffer.alloc(1024, 0)]);

describe("createTarDigestVerifier", () => {
  it("accepts a classic docker save archive when manifest.json Config and blob SHA-256 match", () => {
    const configBytes = Buffer.from(JSON.stringify({ architecture: "amd64", os: "linux" }));
    const hex = crypto.createHash("sha256").update(configBytes).digest("hex");
    const digest = `sha256:${hex}`;
    const manifest = Buffer.from(
      JSON.stringify([{ Config: `blobs/sha256/${hex}`, RepoTags: [], Layers: [] }]),
    );
    const tar = makeTar([
      [`blobs/sha256/${hex}`, configBytes],
      ["manifest.json", manifest],
    ]);

    const verifier = createTarDigestVerifier(digest);
    // Feed in awkward unaligned chunks to prove streaming state machine works across boundaries.
    for (let i = 0; i < tar.byteLength; i += 137) {
      verifier.feed(tar.subarray(i, Math.min(i + 137, tar.byteLength)));
    }
    expect(verifier.finish().matched).toBe(true);
  });

  it("rejects a tampered blob whose bytes do not hash to the requested digest", () => {
    const configBytes = Buffer.from(JSON.stringify({ architecture: "amd64", os: "linux" }));
    const hex = crypto.createHash("sha256").update(configBytes).digest("hex");
    const digest = `sha256:${hex}`;
    const manifest = Buffer.from(
      JSON.stringify([{ Config: `blobs/sha256/${hex}`, RepoTags: [], Layers: [] }]),
    );
    const tar = makeTar([
      [`blobs/sha256/${hex}`, Buffer.from("tampered-payload")],
      ["manifest.json", manifest],
    ]);

    const verifier = createTarDigestVerifier(digest);
    verifier.feed(tar);
    expect(verifier.finish().matched).toBe(false);
  });

  it("rejects an archive whose metadata references a different digest", () => {
    const otherBytes = Buffer.from(JSON.stringify({ architecture: "amd64" }));
    const otherHex = crypto.createHash("sha256").update(otherBytes).digest("hex");
    const wantedDigest = `sha256:${"a".repeat(64)}`;
    const manifest = Buffer.from(
      JSON.stringify([{ Config: `${otherHex}.json`, RepoTags: [], Layers: [] }]),
    );
    const tar = makeTar([
      [`${otherHex}.json`, otherBytes],
      ["manifest.json", manifest],
    ]);

    const verifier = createTarDigestVerifier(wantedDigest);
    verifier.feed(tar);
    expect(verifier.finish().matched).toBe(false);
  });
});
