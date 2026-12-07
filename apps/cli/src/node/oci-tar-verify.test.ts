import * as crypto from "node:crypto";

import { describe, expect, it } from "vitest";

import { createTarDigestVerifier } from "./oci-tar-verify.ts";

const makeTarEntry = (name: string, content: Buffer, typeFlag = 0x30): Buffer => {
  const header = Buffer.alloc(512, 0);
  header.write(name, 0, Math.min(name.length, 100), "utf8");
  header.write("0000644\0", 100, 8, "utf8");
  header.write("0000000\0", 108, 8, "utf8");
  header.write("0000000\0", 116, 8, "utf8");
  header.write(`${content.byteLength.toString(8).padStart(11, "0")}\0`, 124, 12, "utf8");
  header.write("00000000000\0", 136, 12, "utf8");
  header.fill(0x20, 148, 156);
  header[156] = typeFlag;
  header.write("ustar\0", 257, 6, "utf8");
  header.write("00", 263, 2, "utf8");
  let chksum = 0;
  for (let i = 0; i < 512; i += 1) chksum += header[i] ?? 0;
  header.write(`${chksum.toString(8).padStart(6, "0")}\0 `, 148, 8, "utf8");

  const padLen = (512 - (content.byteLength % 512)) % 512;
  return Buffer.concat([header, content, Buffer.alloc(padLen, 0)]);
};

const makePaxRecord = (key: string, value: string): Buffer => {
  const rest = ` ${key}=${value}\n`;
  let len = rest.length + 1;
  while (String(len).length + rest.length !== len) {
    len = String(len).length + rest.length;
  }
  return Buffer.from(`${String(len)}${rest}`, "utf8");
};

const makeTar = (
  entries: ReadonlyArray<readonly [string, Buffer, number?]>,
  withEof = true,
): Buffer =>
  Buffer.concat([
    ...entries.map(([n, b, tf]) => makeTarEntry(n, b, tf)),
    ...(withEof ? [Buffer.alloc(1024, 0)] : []),
  ]);

const SAMPLE_LAYER = `sha256:${"7".repeat(64)}`;

const sampleConfigBytes = (extra: Record<string, unknown> = {}): Buffer =>
  Buffer.from(
    JSON.stringify({
      architecture: "amd64",
      os: "linux",
      created: "2026-12-07T10:00:00Z",
      config: {
        Entrypoint: ["/usr/bin/sealantd"],
        Cmd: ["--serve"],
        Env: ["PATH=/usr/bin:/bin"],
        User: "1000:1000",
        WorkingDir: "/workspace",
        Labels: { "sh.sealant.role": "workspace" },
      },
      rootfs: { type: "layers", diff_ids: [SAMPLE_LAYER] },
      ...extra,
    }),
    "utf8",
  );

describe("createTarDigestVerifier", () => {
  it("accepts a single-image docker save archive and returns verified config identity", () => {
    const configBytes = sampleConfigBytes();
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
    const result = verifier.finish();
    expect(result.matched).toBe(true);
    expect(result.config).toEqual({
      configDigest: digest,
      os: "linux",
      architecture: "amd64",
      created: "2026-12-07T10:00:00Z",
      rootFsLayers: [SAMPLE_LAYER],
      containerConfig: {
        entrypoint: ["/usr/bin/sealantd"],
        cmd: ["--serve"],
        env: ["PATH=/usr/bin:/bin"],
        user: "1000:1000",
        workingDir: "/workspace",
        labels: { "sh.sealant.role": "workspace" },
      },
    });
  });

  it("handles PAX ('x') and GNU LongLink ('L') headers and stops at 2-block EOF", () => {
    const configBytes = sampleConfigBytes();
    const hex = crypto.createHash("sha256").update(configBytes).digest("hex");
    const digest = `sha256:${hex}`;
    const manifest = Buffer.from(
      JSON.stringify([{ Config: `blobs/sha256/${hex}`, RepoTags: [], Layers: [] }]),
    );
    const paxHeader = makePaxRecord("path", `blobs/sha256/${hex}`);
    const gnuLongName = Buffer.from("manifest.json\0", "utf8");
    const bogusAfterEof = makeTarEntry(
      `blobs/sha256/${hex}`,
      Buffer.from("garbage-after-eof-must-be-ignored"),
    );

    const tar = Buffer.concat([
      makeTar([
        ["PaxHeaders.0/blob", paxHeader, 0x78],
        ["truncated-name", configBytes, 0x30],
        ["././@LongLink", gnuLongName, 0x4c],
        ["ignored-name", manifest, 0x30],
      ]),
      bogusAfterEof,
    ]);

    const verifier = createTarDigestVerifier(digest);
    verifier.feed(tar);
    const result = verifier.finish();
    expect(result.matched).toBe(true);
    expect(result.config?.configDigest).toBe(digest);
  });

  it("rejects truncated tar archives missing the 2-block EOF marker", () => {
    const configBytes = sampleConfigBytes();
    const hex = crypto.createHash("sha256").update(configBytes).digest("hex");
    const digest = `sha256:${hex}`;
    const manifest = Buffer.from(
      JSON.stringify([{ Config: `blobs/sha256/${hex}`, RepoTags: [], Layers: [] }]),
    );
    const truncated = makeTar(
      [
        [`blobs/sha256/${hex}`, configBytes],
        ["manifest.json", manifest],
      ],
      false,
    );

    const verifier = createTarDigestVerifier(digest);
    verifier.feed(truncated);
    expect(verifier.finish().matched).toBe(false);
  });

  it("rejects multi-image archives as ambiguous", () => {
    const configBytes = sampleConfigBytes();
    const hex = crypto.createHash("sha256").update(configBytes).digest("hex");
    const otherBytes = sampleConfigBytes({ created: "2026-12-07T11:00:00Z" });
    const otherHex = crypto.createHash("sha256").update(otherBytes).digest("hex");
    const digest = `sha256:${hex}`;
    const manifest = Buffer.from(
      JSON.stringify([
        { Config: `blobs/sha256/${hex}`, RepoTags: [], Layers: [] },
        { Config: `blobs/sha256/${otherHex}`, RepoTags: [], Layers: [] },
      ]),
    );
    const tar = makeTar([
      [`blobs/sha256/${hex}`, configBytes],
      [`blobs/sha256/${otherHex}`, otherBytes],
      ["manifest.json", manifest],
    ]);

    const verifier = createTarDigestVerifier(digest);
    verifier.feed(tar);
    expect(verifier.finish().matched).toBe(false);
  });

  it("rejects a tampered blob whose bytes do not hash to the requested digest", () => {
    const configBytes = sampleConfigBytes();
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
    const otherBytes = sampleConfigBytes();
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

  it("verifies OCI manifest config.digest linkage and rejects a mismatched config blob", () => {
    const configBytes = sampleConfigBytes();
    const configHex = crypto.createHash("sha256").update(configBytes).digest("hex");
    const configDigest = `sha256:${configHex}`;

    const otherConfigBytes = sampleConfigBytes({ created: "2026-12-07T12:00:00Z" });
    const otherConfigHex = crypto.createHash("sha256").update(otherConfigBytes).digest("hex");

    // Matching OCI image manifest -> configDigest succeeds.
    const matchingManifestBytes = Buffer.from(
      JSON.stringify({
        schemaVersion: 2,
        mediaType: "application/vnd.oci.image.manifest.v1+json",
        config: {
          mediaType: "application/vnd.oci.image.config.v1+json",
          digest: configDigest,
          size: configBytes.byteLength,
        },
        layers: [],
      }),
      "utf8",
    );
    const manifestHex = crypto.createHash("sha256").update(matchingManifestBytes).digest("hex");
    const manifestDigest = `sha256:${manifestHex}`;
    const indexJson = Buffer.from(
      JSON.stringify({
        schemaVersion: 2,
        manifests: [{ digest: manifestDigest, size: matchingManifestBytes.byteLength }],
      }),
      "utf8",
    );
    const matchingTar = makeTar([
      [`blobs/sha256/${manifestHex}`, matchingManifestBytes],
      [`blobs/sha256/${configHex}`, configBytes],
      ["index.json", indexJson],
      [
        "manifest.json",
        Buffer.from(JSON.stringify([{ Config: `blobs/sha256/${configHex}`, Layers: [] }])),
      ],
    ]);
    const okVerifier = createTarDigestVerifier(manifestDigest);
    okVerifier.feed(matchingTar);
    const okResult = okVerifier.finish();
    expect(okResult.matched).toBe(true);
    expect(okResult.config?.configDigest).toBe(configDigest);

    // Mismatched archive: verified OCI manifest points to `configDigest`, while `manifest.json`
    // swaps in a different verified config blob (`otherConfigDigest`) -> MUST be rejected.
    const swappedTar = makeTar([
      [`blobs/sha256/${manifestHex}`, matchingManifestBytes],
      [`blobs/sha256/${otherConfigHex}`, otherConfigBytes],
      ["index.json", indexJson],
      [
        "manifest.json",
        Buffer.from(JSON.stringify([{ Config: `blobs/sha256/${otherConfigHex}`, Layers: [] }])),
      ],
    ]);
    const badVerifier = createTarDigestVerifier(manifestDigest);
    badVerifier.feed(swappedTar);
    const badResult = badVerifier.finish();
    expect(badResult.matched).toBe(false);
    expect(badResult.reason).toContain("does not match manifest.json Config");
  });

  it("verifies containerd OCI image index -> child manifest -> config.digest linkage (ignoring attestation entries)", () => {
    const configBytes = sampleConfigBytes();
    const configHex = crypto.createHash("sha256").update(configBytes).digest("hex");
    const configDigest = `sha256:${configHex}`;

    const childManifestBytes = Buffer.from(
      JSON.stringify({
        schemaVersion: 2,
        mediaType: "application/vnd.oci.image.manifest.v1+json",
        config: { digest: configDigest, size: configBytes.byteLength },
        layers: [],
      }),
      "utf8",
    );
    const childHex = crypto.createHash("sha256").update(childManifestBytes).digest("hex");
    const childDigest = `sha256:${childHex}`;

    const ociIndexBytes = Buffer.from(
      JSON.stringify({
        schemaVersion: 2,
        mediaType: "application/vnd.oci.image.index.v1+json",
        manifests: [
          {
            mediaType: "application/vnd.oci.image.manifest.v1+json",
            digest: childDigest,
            platform: { os: "linux", architecture: "amd64" },
          },
          {
            mediaType: "application/vnd.oci.image.manifest.v1+json",
            digest: `sha256:${"f".repeat(64)}`,
            annotations: { "vnd.docker.reference.type": "attestation-manifest" },
            platform: { os: "unknown", architecture: "unknown" },
          },
        ],
      }),
      "utf8",
    );
    const ociIndexHex = crypto.createHash("sha256").update(ociIndexBytes).digest("hex");
    const ociIndexDigest = `sha256:${ociIndexHex}`;

    const tar = makeTar([
      [`blobs/sha256/${ociIndexHex}`, ociIndexBytes],
      [`blobs/sha256/${childHex}`, childManifestBytes],
      [`blobs/sha256/${configHex}`, configBytes],
      ["index.json", Buffer.from(JSON.stringify({ manifests: [{ digest: ociIndexDigest }] }))],
      [
        "manifest.json",
        Buffer.from(JSON.stringify([{ Config: `blobs/sha256/${configHex}`, Layers: [] }])),
      ],
    ]);

    const verifier = createTarDigestVerifier(ociIndexDigest);
    verifier.feed(tar);
    const res = verifier.finish();
    expect(res.matched).toBe(true);
    expect(res.config?.configDigest).toBe(configDigest);
  });
});
