#!/usr/bin/env node
// The revision of the API this console is built for: the SHA-256 of docs/api/openapi.json, the
// document its client is written from. The server serves a console only of its own revision
// (`api.API_REVISION`, pkg/api/src/revision.blood, which `gates.py api` writes from the same
// document). Run as a script, this checks the two agree.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const doc = readFileSync(new URL("../../docs/api/openapi.json", import.meta.url));

export const API_REVISION = createHash("sha256").update(doc).digest("hex");

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const blood = readFileSync(new URL("../../pkg/api/src/revision.blood", import.meta.url), "utf8");
  const theirs = (blood.match(/pub const API_REVISION: str = "([^"]+)"/) ?? [])[1];
  if (theirs !== API_REVISION) {
    process.stderr.write(`revision: docs/api/openapi.json hashes to ${API_REVISION}, and pkg/api/src/revision.blood says ${theirs ?? "nothing"}: run gates.py api --update\n`);
    process.exit(1);
  }
  process.stdout.write(`revision: ${API_REVISION.slice(0, 12)}, as pkg/api says\n`);
}
