#!/usr/bin/env node
// The revision of the API this console is built for: the SHA-256 of docs/api/openapi.json, the
// document its client is written from. The server works out the same from the document it writes
// (`api.api_revision`; `gates.py api` holds that document to this file, byte for byte), and serves a
// console only of its own revision. No file holds the hash, so two changes to the API conflict only
// where they change it. Run as a script, this says it.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const doc = readFileSync(new URL("../../docs/api/openapi.json", import.meta.url));

export const API_REVISION = createHash("sha256").update(doc).digest("hex");

if (process.argv[1] === fileURLToPath(import.meta.url)) process.stdout.write(`${API_REVISION}\n`);
