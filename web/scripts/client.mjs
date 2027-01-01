#!/usr/bin/env node
// Writes the console's client from the API's document, so a route and its client cannot drift:
// docs/api/openapi.json (written by `mend-server api-doc` from pkg/api) becomes
// src/api/generated.ts: a type for each body, the schemas the client checks answers against, each
// operation's method, path and answers, the events by kind, and the API's revision (the SHA-256 of
// the document, as pkg/api/src/revision.blood says it).
//
//   node scripts/client.mjs           writes src/api/generated.ts
//   node scripts/client.mjs --check   fails if src/api/generated.ts is not what the document makes

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const DOC = fileURLToPath(new URL("../../docs/api/openapi.json", import.meta.url));
const OUT = fileURLToPath(new URL("../src/api/generated.ts", import.meta.url));

const nameOf = (ref) => ref.replace("#/components/schemas/", "");
const jsdoc = (text, indent) => {
  if (text === undefined || text === "") return "";
  const lines = text.replace(/\*\//g, "*\\/").split("\n");
  return `${indent}/** ${lines.join(`\n${indent} * `)} */\n`;
};
const key = (k) => (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(k) ? k : JSON.stringify(k));

/** The TypeScript type of a schema of the document. */
export const tsType = (s, indent = "") => {
  if (s.$ref !== undefined) return nameOf(s.$ref);
  const types = s.type === undefined ? [] : typeof s.type === "string" ? [s.type] : s.type;
  if (types.length > 1) return types.map((t) => tsType({ ...s, type: t }, indent)).join(" | ");
  switch (types[0]) {
    case "string":
      return "string";
    case "integer":
    case "number":
      return "number";
    case "boolean":
      return "boolean";
    case "null":
      return "null";
    case "array":
      return `ReadonlyArray<${tsType(s.items ?? {}, indent)}>`;
    case "object": {
      if (s.properties === undefined) return "Readonly<Record<string, unknown>>";
      const required = new Set(s.required ?? []);
      const inner = `${indent}  `;
      const fields = Object.entries(s.properties).map(([k, p]) => `${jsdoc(p.description, inner)}${inner}readonly ${key(k)}${required.has(k) ? "" : "?"}: ${tsType(p, inner)};`);
      return `{\n${fields.join("\n")}\n${indent}}`;
    }
    default:
      return "unknown";
  }
};

/** A schema with only what the runtime check reads: no descriptions, defaults or formats. */
export const lean = (s) => {
  if (s === null || typeof s !== "object") return s;
  const out = {};
  for (const k of ["$ref", "type", "required"]) if (s[k] !== undefined) out[k] = s[k];
  if (s.items !== undefined) out.items = lean(s.items);
  if (s.properties !== undefined) out.properties = Object.fromEntries(Object.entries(s.properties).map(([k, v]) => [k, lean(v)]));
  return out;
};

const answerOf = (response) => {
  const content = response.content ?? {};
  const json = content["application/json"]?.schema;
  if (json !== undefined) return { kind: "json", schema: json.$ref === undefined ? null : nameOf(json.$ref) };
  const type = Object.keys(content)[0];
  return { kind: type === undefined ? "empty" : type };
};

/** The generated file's text for document `text`. */
export const generate = (text) => {
  const d = JSON.parse(text);
  const revision = createHash("sha256").update(text).digest("hex");
  const schemas = d.components?.schemas ?? {};
  const out = [];
  out.push("// Written by `node scripts/client.mjs` from docs/api/openapi.json; do not edit. `pnpm check` fails");
  out.push("// when it is not what the document makes.");
  out.push("/* oxlint-disable */");
  out.push("");
  out.push("/** The API's revision: the SHA-256 of the document, as pkg/api/src/revision.blood says it. */");
  out.push(`export const API_REVISION = ${JSON.stringify(revision)};`);
  out.push("");
  for (const [name, s] of Object.entries(schemas)) {
    out.push(`${jsdoc(s.description, "")}export type ${name} = ${tsType(s)};`);
    out.push("");
  }
  out.push("/** Each body's schema, as the client checks an answer against it (`conforms`). */");
  out.push(`export const SCHEMAS: Readonly<Record<string, import("./conforms.ts").Schema>> = ${JSON.stringify(Object.fromEntries(Object.entries(schemas).map(([k, v]) => [k, lean(v)])))};`);
  out.push("");
  const ops = [];
  for (const [path, methods] of Object.entries(d.paths ?? {})) {
    for (const [method, op] of Object.entries(methods)) {
      const answers = Object.fromEntries(Object.entries(op.responses ?? {}).map(([status, r]) => [status, { ...answerOf(r), ...(r["x-mend-codes"] === undefined ? {} : { codes: r["x-mend-codes"] }) }]));
      const body = op.requestBody?.content?.["application/json"]?.schema?.$ref;
      const params = (op.parameters ?? []).map((p) => ({ name: p.name, in: p.in, required: p.required === true }));
      ops.push({ id: op.operationId, method: method.toUpperCase(), path, body: body === undefined ? null : nameOf(body), params, answers });
    }
  }
  out.push("/** Every operation of the API, by its id: method, path, parameters, body and answers by status. */");
  out.push(`export const OPERATIONS = ${JSON.stringify(Object.fromEntries(ops.map((o) => [o.id, o])), null, 1)} as const;`);
  out.push("");
  out.push("export type OperationId = keyof typeof OPERATIONS;");
  out.push("");
  out.push("/** Each operation's JSON request body, for those that take one. */");
  out.push("export interface Bodies {");
  for (const o of ops) if (o.body !== null) out.push(`  readonly ${o.id}: ${o.body};`);
  out.push("}");
  out.push("");
  out.push("/** Each operation's JSON answer on success, for those that answer JSON. */");
  out.push("export interface Answers {");
  for (const o of ops) {
    const ok = Object.entries(o.answers).filter(([s, a]) => s.startsWith("2") && a.kind === "json" && a.schema !== null);
    if (ok.length > 0) out.push(`  readonly ${o.id}: ${[...new Set(ok.map(([, a]) => a.schema))].join(" | ")};`);
  }
  out.push("}");
  out.push("");
  const events = Object.fromEntries(Object.entries(d["x-mend-events"] ?? {}).map(([k, v]) => [k, nameOf(v.$ref)]));
  out.push("/** Each event kind this version knows, and the schema of its data (`api.read_event`). */");
  out.push(`export const EVENTS = ${JSON.stringify(events, null, 1)} as const;`);
  out.push("");
  out.push("export type EventKind = keyof typeof EVENTS;");
  out.push("");
  out.push("/** Each known kind's data. */");
  out.push("export interface EventData {");
  for (const [k, v] of Object.entries(events)) out.push(`  readonly ${JSON.stringify(k)}: ${v};`);
  out.push("}");
  out.push("");
  const feed = Object.fromEntries(Object.entries(d["x-mend-feed"] ?? {}).map(([k, v]) => [k, nameOf(v.$ref)]));
  out.push("/** Each frame of the session list's feed (`GET /summaries/feed`), and the schema of its data. */");
  out.push(`export const FEED = ${JSON.stringify(feed, null, 1)} as const;`);
  out.push("");
  out.push("/** Each feed frame's data. */");
  out.push("export interface FeedData {");
  for (const [k, v] of Object.entries(feed)) out.push(`  readonly ${JSON.stringify(k)}: ${v};`);
  out.push("}");
  out.push("");
  const waiting = d["x-mend-waiting"] ?? { waiting_reason: [], waiting_on: [] };
  out.push("/** Every code this version's `SessionSummary.waiting_reason` says (`api.Waiting`). A newer server may say another: read it as text. */");
  out.push(`export const WAITING_REASONS = ${JSON.stringify(waiting.waiting_reason)} as const;`);
  out.push("");
  out.push("export type WaitingReason = (typeof WAITING_REASONS)[number];");
  out.push("");
  out.push("/** Every `SessionSummary.waiting_on` this version says. */");
  out.push(`export const WAITING_ON = ${JSON.stringify(waiting.waiting_on)} as const;`);
  out.push("");
  out.push("export type WaitingOn = (typeof WAITING_ON)[number];");
  out.push("");
  out.push("/** Every code this version's audit rows hold (`api.AuditAction`). An older row, or a newer server, may hold another: read it as text. */");
  out.push(`export const AUDIT_ACTIONS = ${JSON.stringify(d["x-mend-audit"] ?? [])} as const;`);
  out.push("");
  out.push("export type AuditAction = (typeof AUDIT_ACTIONS)[number];");
  out.push("");
  return out.join("\n");
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const text = readFileSync(DOC, "utf8");
  const made = generate(text);
  if (process.argv.includes("--check")) {
    let have = "";
    try {
      have = readFileSync(OUT, "utf8");
    } catch {
      // Missing: the comparison below fails, and says how to fix it.
    }
    if (have !== made) {
      process.stderr.write("client: web/src/api/generated.ts is not what docs/api/openapi.json makes: run `node scripts/client.mjs` in web/ and commit it\n");
      process.exit(1);
    }
    process.stdout.write("client: web/src/api/generated.ts is what docs/api/openapi.json makes\n");
  } else {
    writeFileSync(OUT, made);
    process.stdout.write(`client: wrote ${OUT}\n`);
  }
}
