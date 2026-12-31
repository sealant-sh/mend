#!/usr/bin/env node
// After `vite build`: writes each file's Brotli and gzip copies beside it, and `manifest.json`,
// which mend-server checks the whole build against before it serves any of it
// (apps/mend-server/src/console.blood). Run as `node scripts/manifest.mjs dist`.

import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { brotliCompressSync, constants, gzipSync } from "node:zlib";

import { API_REVISION } from "./revision.mjs";

const dist = process.argv[2] ?? "dist";
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** Text worth compressing; fonts and images are compressed already. */
const COMPRESS = /\.(html|js|mjs|css|svg|json|txt|map|wasm)$/;

const filesOf = (dir) =>
  readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    return statSync(full).isDirectory() ? filesOf(full) : [full];
  });

const build = (readFileSync(join(dist, "index.html"), "utf8").match(/<meta name="mend-build" content="([^"]+)"/) ?? [])[1];
if (build === undefined || build.includes("%")) {
  process.stderr.write("manifest: index.html names no build: was it built with vite build?\n");
  process.exit(1);
}

const files = [];
for (const full of filesOf(dist).sort()) {
  const path = relative(dist, full).split(sep).join("/");
  if (path === "manifest.json" || path.endsWith(".br") || path.endsWith(".gz")) continue;
  const bytes = readFileSync(full);
  const entry = { path, sha256: sha256(bytes), bytes: bytes.length };
  if (COMPRESS.test(path) && bytes.length > 512) {
    const br = brotliCompressSync(bytes, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } });
    const gz = gzipSync(bytes, { level: 9 });
    if (br.length < bytes.length) {
      writeFileSync(`${full}.br`, br);
      entry.br = sha256(br);
    }
    if (gz.length < bytes.length) {
      writeFileSync(`${full}.gz`, gz);
      entry.gz = sha256(gz);
    }
  }
  files.push(entry);
}

writeFileSync(join(dist, "manifest.json"), `${JSON.stringify({ format: 1, build, api: API_REVISION, files }, null, 2)}\n`);
const total = files.reduce((n, f) => n + f.bytes, 0);
process.stdout.write(`manifest: build ${build}, ${files.length} files, ${total} bytes before compression\n`);
