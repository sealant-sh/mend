#!/usr/bin/env node
// After `vite build`: writes each file's Brotli and gzip copies beside it, and `manifest.json`,
// which mend-server checks the whole build against before it serves any of it
// (apps/mend-server/src/console.blood). Run as `node scripts/manifest.mjs dist`.

import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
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

/**
 * The files the terminal's frame loads, by name (docs/blood-terminals.md, "The console"): its page,
 * and each script and stylesheet Vite's manifest says it loads, followed through its imports. The
 * server gives only these the CORS header the sandboxed frame needs, never a path or a pattern.
 * Vite's own manifest is then removed: the server serves no file it doesn't name.
 */
const frameFiles = () => {
  const vite = join(dist, ".vite", "manifest.json");
  if (!existsSync(vite)) {
    process.stderr.write("manifest: no .vite/manifest.json: was it built with vite build?\n");
    process.exit(1);
  }
  const chunks = JSON.parse(readFileSync(vite, "utf8"));
  rmSync(join(dist, ".vite"), { recursive: true });
  const entry = chunks["terminal.html"];
  if (entry === undefined) {
    process.stderr.write("manifest: the build has no terminal.html\n");
    process.exit(1);
  }
  const out = new Set(["terminal.html"]);
  const visit = (chunk) => {
    if (out.has(chunk.file)) return;
    out.add(chunk.file);
    for (const css of chunk.css ?? []) out.add(css);
    for (const name of chunk.imports ?? []) visit(chunks[name]);
  };
  visit(entry);
  return [...out].sort();
};
const frame = frameFiles();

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

for (const path of frame) {
  if (!files.some((f) => f.path === path)) {
    process.stderr.write(`manifest: the frame's ${path} is not in the build\n`);
    process.exit(1);
  }
}
writeFileSync(join(dist, "manifest.json"), `${JSON.stringify({ format: 1, build, api: API_REVISION, files, frame }, null, 2)}\n`);
const total = files.reduce((n, f) => n + f.bytes, 0);
process.stdout.write(`manifest: build ${build}, ${files.length} files, ${total} bytes before compression\n`);
