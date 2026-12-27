#!/usr/bin/env node
//   node feature-map-agent.mjs --install      put this file where `claude` resolves
//   claude --print … --input-format stream-json …   as Mend launches it
//
// The process behind the name `claude` for a Feature Map generation on a stack with no agent login
// (recipes/feature-map-interview.mjs). It speaks Claude Code's stream-json on stdio, as
// claude-protocol-standin.mjs does, and calls Mend's own MCP tools through the workspace's bridge
// (`/run/mend/bin/mend mcp`). What it asks and maps is scripted here; the tools, the waiting, the
// answers, the charter and the map are Mend's. One line of its record says each call and answer.
//
// A turn's text picks the script: "Generate the Mend Feature Map" interviews and maps (a re-grill
// asks only what the prompt says to revisit), "Update the Mend Feature Map" saves one feature and
// asks nothing. In a project of several repositories (recipes/feature-map-across-repositories.mjs)
// both read each repository where the prompt says it is, first send a file that names none, and save
// what the refusal asks for. Anything else is answered in a word. Self-contained: it travels in an install
// command.

import { spawn, spawnSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const SELF = fileURLToPath(import.meta.url);
const HOME = "/tmp/feature-map-agent.mjs";
const VERSION = "2.1.999 (Feature Map stand-in)";
const args = process.argv.slice(2);
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const record = (fields) =>
  appendFileSync(
    "/tmp/feature-map-agent.jsonl",
    `${JSON.stringify({ at: Date.now(), ...fields })}\n`,
  );

if (args[0] === "--install") {
  if (SELF !== HOME) copyFileSync(SELF, HOME);
  const found = spawnSync("sh", ["-lc", "command -v claude"], { encoding: "utf8" }).stdout.trim();
  if (found === "") throw new Error("no claude on PATH");
  const shim = `#!/bin/sh\nexec '${process.execPath}' '${HOME}' "$@"\n`;
  const bin = dirname(found);
  const mode = statSync(bin).mode & 0o7777;
  // The directory may be root's: sealantd grants the user CAP_FOWNER, so its mode can be lent.
  try {
    renameSync(found, `${found}.real`);
  } catch {
    chmodSync(bin, mode | 0o002);
    renameSync(found, `${found}.real`);
  }
  writeFileSync(found, shim, { mode: 0o755 });
  chmodSync(bin, mode);
  console.log(`claude is the Feature Map stand-in at ${found}`);
  process.exit(0);
}
if (args.includes("--version") || args.includes("-v")) {
  console.log(VERSION);
  process.exit(0);
}

const flag = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : null);
const sessionId = flag("--resume") ?? flag("--session-id") ?? "feature-map-agent";
const send = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
let said = 0;
const say = (text) =>
  send({
    type: "assistant",
    session_id: sessionId,
    message: { id: `msg-${++said}`, role: "assistant", content: [{ type: "text", text }] },
  });

/** Mend's MCP server as the harness starts it. */
const mend = () => {
  const child = spawn("/run/mend/bin/mend", ["mcp"], { stdio: ["pipe", "pipe", "inherit"] });
  const pending = new Map();
  let id = 0;
  createInterface({ input: child.stdout }).on("line", (line) => {
    const message = JSON.parse(line);
    pending.get(message.id)?.(message);
    pending.delete(message.id);
  });
  const request = (method, params) =>
    new Promise((resolve) => {
      pending.set(++id, resolve);
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  return {
    open: async () => {
      await request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "feature-map-agent", version: "1" },
      });
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`,
      );
      const { result } = await request("tools/list", {});
      return result.tools.map((tool) => tool.name);
    },
    call: async (name, input) => {
      const from = Date.now();
      const { result, error } = await request("tools/call", { name, arguments: input });
      const text = error?.message ?? result.content.map((block) => block.text ?? "").join("\n");
      record({
        call: name,
        topic: input.topic,
        ms: Date.now() - from,
        isError: result?.isError === true,
        text,
      });
      return text;
    },
    close: () => child.kill(),
  };
};

const DOMAINS = [
  ["Checkout", ["Cart totals", "Coupons", "Guest checkout"]],
  ["Refunds", ["Partial refunds", "Refund approvals"]],
  ["Accounts", ["Sign in with email", "Order history"]],
];
const areas = (list) => list.map(([name, features]) => ({ name, features }));
const QUESTIONS = [
  {
    topic: "Scope",
    question: "What should the map leave out?",
    facts: ["README.md is the only file outside src.", "docs has no product code."],
    options: [
      {
        label: "Leave out docs",
        recommended: true,
        settles: { include: ["src"], exclude: ["docs"] },
      },
      { label: "Map everything", settles: { include: ["src", "docs"], exclude: [] } },
    ],
  },
  {
    topic: "Slicing",
    question: "How does your team slice this repository?",
    facts: [
      "41 of the last 50 pull request titles start with Checkout, Refunds or Accounts.",
      "CODEOWNERS names two teams.",
    ],
    options: [
      { label: "By product domain", recommended: true, outline: areas(DOMAINS) },
      {
        label: "By team",
        description: "Payments and Growth, as CODEOWNERS divides it",
        outline: areas([
          ["Payments", ["Cart totals", "Coupons", "Partial refunds", "Refund approvals"]],
          ["Growth", ["Guest checkout", "Sign in with email", "Order history"]],
        ]),
      },
    ],
  },
  {
    topic: "Feature size",
    question: "What counts as one feature?",
    facts: ["Most pull requests change one capability end to end."],
    options: [
      { label: "One capability a customer uses on its own", recommended: true },
      { label: "One screen" },
    ],
  },
];

const interview = async (tools, prompt) => {
  const sources = [
    ["Repository", "128 files in 1 app and 2 packages"],
    ["CODEOWNERS", "2 teams: Payments and Growth"],
    ["Pull requests", "50 merged in 90 days, scoped by product"],
    ["Database", "Postgres through Drizzle, 9 tables"],
  ];
  const found = [
    { path: "src/web", kind: "Next.js" },
    { path: "src/api", kind: "tRPC" },
    { path: "src/db", kind: "Drizzle" },
  ];
  for (let at = 0; at <= sources.length; at++) {
    await tools.call("feature_map_reading", {
      sources: sources.map(([name, summary], n) => ({
        name,
        status: n < at ? "done" : n === at ? "reading" : "next",
        ...(n < at ? { summary } : {}),
      })),
      found: found.slice(0, at),
    });
    await wait(1500);
  }
  say("I've read the repository and its pull requests. A few choices are still open.");
  const revisit = /wants to revisit: ([^.]*)\. When you do ask/.exec(prompt)?.[1]?.split(", ");
  const regrill = prompt.includes("This is a re-grill.");
  for (const question of QUESTIONS)
    if (!regrill || revisit?.includes(question.topic)) {
      await tools.call("feature_map_ask", question);
      await wait(300);
    }
  let proposed = DOMAINS.map(([name, features]) => ({
    name,
    features: features.map((feature) => ({ name: feature, summary: `${feature} for a shopper.` })),
  }));
  let accepted = null;
  while (accepted === null) {
    const text = await tools.call("feature_map_propose_outline", { areas: proposed });
    if (text.startsWith("The person accepted"))
      accepted = JSON.parse(text.slice(text.indexOf("[")));
    else if (text.startsWith("They want")) proposed = proposed.slice(0, -1);
    else return `Stopped: ${text}`;
  }
  let mode = "replace";
  for (const area of accepted) {
    await wait(2500);
    await tools.call("feature_map_save", {
      mode,
      features: area.features.map((feature) => ({
        name: feature.name,
        area: area.area,
        description: feature.summary ?? feature.name,
        evidence: {
          files: ["README.md"],
          routes: [],
          services: [],
          verify: `Open ${feature.name}.`,
          kind: "ui",
        },
      })),
    });
    mode = "update";
  }
  await tools.call("feature_map_finish", { summary: "Mapped the outline." });
  return `Mapped ${accepted.length} areas.`;
};

const update = async (tools, prompt) => {
  const charter = JSON.parse(/^Map charter: (.*)$/m.exec(prompt)?.[1] ?? "null");
  await tools.call("feature_map_save", {
    mode: "update",
    features: [
      {
        name: "Gift cards",
        area: charter?.slicing?.areas?.[0] ?? "No charter",
        description: "Pay with a gift card.",
        evidence: { files: ["README.md"], routes: [], services: [], verify: "Pay with one." },
      },
    ],
  });
  await tools.call("feature_map_finish", {});
  return "Added Gift cards.";
};

/** The repositories a prompt names, each with the commit its folder really holds. */
const repositoriesOf = (prompt) =>
  [...prompt.matchAll(/^- ([\w.-]+): (\/workspace\/repo\/\1), from branch/gm)].map(
    ([, name, dir]) => ({
      name,
      head: spawnSync("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim(),
    }),
  );

const across = async (tools, prompt, repositories) => {
  const updating = prompt.includes("Update the Mend Feature Map");
  say(`Found ${repositories.map(({ name, head }) => `${name} at ${head}`).join(", ")}`);
  const names = repositories.map(({ name }) => name);
  const [first, second = first] = names;
  const last = names.at(-1);
  const at = (name) => `${name}:src/summary.ts`;
  // The scan of one feature is reported in the reply, as JSON.
  if (prompt.startsWith("Map the code architecture"))
    return JSON.stringify({
      flows: [
        {
          id: "scan",
          title: "Scanned",
          steps: [{ id: "s1", order: 1, title: "Open", file: at(second), line: 1 }],
        },
      ],
    });
  const evidence = (files, more = {}) => ({
    files,
    routes: [],
    services: [],
    verify: "Read it.",
    ...more,
  });
  const feature = (name, area, files, more) => ({
    name,
    area,
    description: `${name}.`,
    evidence: evidence(files, more),
  });
  if (updating) {
    await tools.call("feature_map_save", {
      mode: "update",
      features: [feature("Typed client", "Checkout", [`${last}:src/summary.ts`])],
    });
    await tools.call("feature_map_finish", {});
    return "Updated.";
  }
  await tools.call("feature_map_reading", {
    sources: names.map((name) => ({ name, status: "done", summary: "2 files" })),
    found: names.map((name) => ({ path: `${name}:src` })),
  });
  const outline = [
    { name: "Checkout", features: [{ name: "Order totals" }, { name: "Order page" }] },
  ];
  const answer = await tools.call("feature_map_propose_outline", { areas: outline });
  if (!answer.startsWith("The person accepted")) return `Stopped: ${answer}`;
  const save = (files) =>
    tools.call("feature_map_save", {
      mode: "replace",
      features: [
        feature("Order totals", "Checkout", files, {
          specs: [{ title: "Web readme", path: `${second}:README.md` }],
        }),
        feature("Order page", "Checkout", [`${second}:src/summary.ts`]),
      ],
    });
  say(`Refused: ${await save(["src/summary.ts"])}`);
  await save([`${first}/src/summary.ts`, `/workspace/repo/${second}/src/summary.ts`]);
  await tools.call("feature_map_set_api", {
    surface: { name: "Checkout API", kind: "routes", source: at(first), mode: "generate" },
    openapi: JSON.stringify({
      openapi: "3.1.0",
      info: { title: "Checkout API", version: "1" },
      paths: {
        "/totals": {
          get: {
            operationId: "getTotals",
            tags: ["Totals"],
            summary: "Totals of an order",
            "x-mend-feature": "Order totals",
            "x-mend-source": `${at(first)}:1`,
            responses: { 200: { description: "Totals" } },
          },
        },
      },
    }),
  });
  await tools.call("feature_map_set_queries", {
    mode: "replace",
    queries: [
      {
        name: "ordersByPage",
        engine: "postgres",
        layer: "raw sql",
        operation: "SELECT",
        tables: ["orders"],
        statement: "select id from orders limit 50",
        file: at(second),
        line: 1,
        features: ["Order totals"],
      },
    ],
  });
  await tools.call("feature_map_set_architecture", {
    feature: "Order totals",
    flows: [
      {
        id: "main",
        title: "See the total",
        steps: [
          { id: "s1", order: 1, title: "Open the order", file: at(second), line: 1 },
          { id: "s2", order: 2, title: "Add it up", file: at(first), line: 1 },
        ],
      },
    ],
    stateMachines: [
      {
        id: "order",
        title: "Order",
        sourceFile: at(first),
        states: [
          { id: "open", label: "Open" },
          { id: "paid", label: "Paid" },
        ],
        transitions: [{ from: "open", to: "paid", trigger: "Pay", file: at(second), line: 1 }],
      },
    ],
    schema: {
      schemaFile: at(first),
      tables: [{ name: "orders", columns: [{ name: "id", type: "uuid", pk: true }] }],
      queries: [],
    },
  });
  await tools.call("feature_map_finish", {});
  return "Mapped every repository.";
};

let running = null;
const end = (text, failed = false) =>
  send({
    type: "result",
    subtype: failed ? "error_during_execution" : "success",
    session_id: sessionId,
    is_error: failed,
    ...(failed ? { errors: [text] } : { result: text }),
  });
const turn = async (text) => {
  const scanning = text.startsWith("Map the code architecture");
  const script = scanning
    ? across
    : text.includes("Generate the Mend Feature Map")
      ? interview
      : text.includes("Update the Mend Feature Map")
        ? update
        : null;
  if (script === null) {
    say("Noted.");
    end("Noted.");
    return;
  }
  const tools = mend();
  running = tools;
  const names = await tools.open();
  record({ tools: names.filter((name) => name.startsWith("feature_map")) });
  const repositories = repositoriesOf(text);
  const reply = await (repositories.length > 0
    ? across(tools, text, repositories)
    : script(tools, text));
  if (running !== tools) return;
  running = null;
  tools.close();
  say(reply);
  end(reply);
};

send({
  type: "system",
  subtype: "init",
  session_id: sessionId,
  tools: [],
  model: "feature-map-stand-in",
  permissionMode: "default",
});
for await (const line of createInterface({ input: process.stdin })) {
  if (line.trim() === "") continue;
  const value = JSON.parse(line);
  if (value.type === "user") {
    const { content } = value.message;
    const text =
      typeof content === "string" ? content : content.map((block) => block.text ?? "").join("\n");
    if (running === null) void turn(text).catch((cause) => record({ failed: String(cause) }));
    else record({ steered: text });
  }
  if (value.type === "control_request") {
    send({
      type: "control_response",
      response: { subtype: "success", request_id: value.request_id, response: {} },
    });
    if (value.request?.subtype === "interrupt" && running !== null) {
      running.close();
      running = null;
      end("Interrupted.", true);
    }
  }
}
