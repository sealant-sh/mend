import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import type { ProjectEnv } from "#/api/generated.ts";

import { deliveryWords, type EnvEntry, envRefusal, expands, looksSecret, nameProblem, parseDotenv, planOf, reachWords, renameOf, secretWhy, settle, urlPassword, valueProblem } from "./env.ts";

/**
 * The same rules as `pkg/projectenv`: the console reads a name and a `.env` file as the server and
 * `mend env load` do. A file's cases, and where each name goes, are in one file both languages'
 * tests read (`pkg/projectenv/testdata/dotenv.json`), so the two can't drift.
 */

describe("a name, as the server takes it", () => {
  it("is a shell's, and never Mend's own, the workspace's or one the agents read", () => {
    expect(nameProblem("DATABASE_URL")).toBe("");
    expect(nameProblem("_x1")).toBe("");
    expect(nameProblem("myapp_OPENAI_API_KEY")).toBe("");
    expect(nameProblem("")).toBe("a name is needed");
    for (const n of ["1X", "A-B", "A B"]) expect(nameProblem(n)).not.toBe("");
    expect(nameProblem("x".repeat(129))).toBe("a name is at most 128 bytes");
    expect(nameProblem("MEND_ORIGIN")).toBe("names beginning with MEND_ are Mend's own");
    expect(nameProblem("mend_origin")).toBe("names beginning with MEND_ are Mend's own");
    expect(nameProblem("PATH")).toContain("set by Mend for the workspace");
    expect(nameProblem("https_proxy")).toContain("set by Mend");
    expect(nameProblem("GIT_CONFIG_COUNT")).toContain("GIT_CONFIG_");
    expect(nameProblem("LD_PRELOAD")).toContain("LD_");
    for (const n of ["ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CONFIG_DIR", "OPENAI_API_KEY", "OPENAI_BASE_URL", "CODEX_HOME", "CODEX_API_KEY", "AWS_BEARER_TOKEN_BEDROCK", "openai_api_key"]) {
      expect(nameProblem(n)).toContain("read by the agent itself");
    }
    expect(nameProblem("OPENAI_API_KEY")).toBe(
      'OPENAI_API_KEY is read by the agent itself, which would use it in place of its own login for every session of the project: save it as MYAPP_OPENAI_API_KEY, and start your app with OPENAI_API_KEY="$MYAPP_OPENAI_API_KEY" in front of its command',
    );
    for (const n of ["AWS_REGION", "NEXT_PUBLIC_OPENAI", "CLAUDEISH"]) expect(nameProblem(n)).toBe("");
  });

  it("holds a value of any bytes but NUL, up to 32 KiB", () => {
    expect(valueProblem("postgres://u@h/db?x=1 ümlaut")).toBe("");
    expect(valueProblem("a\u0000b")).toBe("a value may not hold a NUL byte");
    expect(valueProblem("x".repeat(32_768))).toBe("");
    expect(valueProblem("x".repeat(32_769))).toBe("a value is at most 32 KiB");
  });

  it("routes a name that looks like a secret's to the secrets", () => {
    for (const n of ["GITHUB_TOKEN", "client_secret", "DB_PASSWORD", "SMTP_PASSWD", "AWS_CREDENTIALS", "STRIPE_APIKEY", "SIGNING_KEY", "key"]) expect(looksSecret(n), n).toBe(true);
    for (const n of ["PORT", "NODE_ENV", "KEYBOARD", "PUBLIC_URL", "MONKEY_BUSINESS"]) expect(looksSecret(n), n).toBe(false);
  });

  it("tells apart a value other tools would expand", () => {
    for (const v of ["${HOME}/x", "$HOME", "a$_B", "https://${HOST}:1"]) expect(expands(v), v).toBe(true);
    for (const v of ["", "$", "cost $5", "a$-b", "plain"]) expect(expands(v), v).toBe(false);
  });
});

interface Cases {
  readonly parse: ReadonlyArray<{ readonly case: string; readonly text: string; readonly entries: ReadonlyArray<{ name: string; value: string; line: number }>; readonly unread: ReadonlyArray<{ line: number; why: string }> }>;
  readonly route: ReadonlyArray<{ readonly case: string; readonly name: string; readonly value: string; readonly lane: "variable" | "secret"; readonly why: string }>;
}
const cases = JSON.parse(readFileSync(join(process.cwd(), "..", "pkg", "projectenv", "testdata", "dotenv.json"), "utf8")) as Cases;

describe("a .env file and where each name goes, from the cases pkg/projectenv's tests read", () => {
  it("has cases of both kinds", () => {
    expect(cases.parse.length).toBeGreaterThan(0);
    expect(cases.route.length).toBeGreaterThan(0);
  });
  for (const c of cases.parse) {
    it(`reads: ${c.case}`, () => {
      expect(parseDotenv(c.text)).toEqual({ entries: c.entries, unread: c.unread });
    });
  }
  for (const c of cases.route) {
    it(`routes: ${c.case}`, () => {
      expect(secretWhy(c.name, c.value)).toBe(c.why);
      expect(secretWhy(c.name, c.value) === "" ? "variable" : "secret").toBe(c.lane);
    });
  }
  it("finds no password where there is none", () => {
    for (const v of ["x://:@h", "://", "a://b:c", "plain:text@host", ""]) expect(urlPassword(v), v).toBe(false);
  });
});

const now = (over: Partial<ProjectEnv> = {}): ProjectEnv => ({ project: "p1", revision: 3, may_change: true, keeps_secrets: true, variables: [{ name: "PORT", value: "3000" }], secrets: [{ name: "STRIPE_KEY", delivery: "direct" }], ...over });

describe("an import's plan", () => {
  it("routes each entry as the CLI does, keeps a person's own choice, and says why one can't be stored", () => {
    const { entries } = parseDotenv("PORT=8080\nGITHUB_TOKEN=ghp_madeup\nSTRIPE_KEY=sk_madeup\nOPENAI_API_KEY=sk-madeup\nAPI_URL=https://api.example.com\nDATABASE_URL=postgres://app:madeup@db/app\n");
    const plan = planOf(entries, now(), { API_URL: "variable" });
    expect(plan.map((p) => [p.name, p.lane, p.routed])).toEqual([
      ["PORT", "variable", ""],
      ["GITHUB_TOKEN", "secret", "its name looks like a secret's"],
      ["STRIPE_KEY", "secret", "its name looks like a secret's"],
      ["OPENAI_API_KEY", "secret", "its name looks like a secret's"],
      ["API_URL", "variable", ""],
      ["DATABASE_URL", "secret", "its value is a URL with a password in it"],
    ]);
    const own = plan.find((p) => p.name === "OPENAI_API_KEY");
    expect(own?.refused).toContain("is read by the agent itself");
    expect(own?.rename).toBe("MYAPP_OPENAI_API_KEY");
    expect(plan.find((p) => p.name === "PORT")?.refused).toBe("");
    expect(plan.find((p) => p.name === "PORT")?.rename).toBe("");
    // Made a variable, though it is a secret now: refused, as the server refuses it, with no name offered.
    const moved = planOf(entries, now(), { STRIPE_KEY: "variable" });
    expect(moved.find((p) => p.name === "STRIPE_KEY")?.refused).toBe("STRIPE_KEY is a secret now: remove it first, or make this a secret too.");
    expect(moved.find((p) => p.name === "STRIPE_KEY")?.rename).toBe("");
  });

  it("offers no name the file holds too, or one that is refused itself", () => {
    expect(renameOf("OPENAI_API_KEY")).toBe("MYAPP_OPENAI_API_KEY");
    expect(renameOf("PATH")).toBe("");
    expect(renameOf("MEND_X")).toBe("");
    expect(planOf(parseDotenv("OPENAI_API_KEY=a\nMYAPP_OPENAI_API_KEY=b\n").entries, now(), {})[0]?.rename).toBe("");
    expect(planOf(parseDotenv("OPENAI_API_KEY=a\n").entries, now({ variables: [{ name: "MYAPP_OPENAI_API_KEY", value: "x" }] }), {})[0]?.rename).toBe("");
  });

  it("offers to move a name the project holds as a variable to the secrets, and never a secret to the variables", () => {
    const parsed = parseDotenv("DATABASE_URL=postgres://app:madeup@db/app\nSTRIPE_KEY=sk_madeup\n");
    const held = now({ variables: [{ name: "DATABASE_URL", value: "postgres://app@db/app" }] });
    const plan = planOf(parsed.entries, held, { STRIPE_KEY: "variable" });
    expect(plan[0]).toMatchObject({ name: "DATABASE_URL", lane: "secret", moves: true, keeps: true, refused: "DATABASE_URL is a variable now, which everyone who sees the project reads." });
    // Kept a variable: the plan stores it as one, and it is no longer refused.
    expect(planOf(parsed.entries, held, { DATABASE_URL: "variable" })[0]).toMatchObject({ lane: "variable", refused: "", keeps: false });
    // Made a secret by the person, not by our guess: only the move is offered.
    expect(planOf(parsed.entries, held, { DATABASE_URL: "secret" })[0]).toMatchObject({ moves: true, keeps: false });
    // A secret now, made a variable by the person: refused, with nothing but leaving it out.
    expect(plan[1]).toMatchObject({ name: "STRIPE_KEY", lane: "variable", moves: false, rename: "" });
    expect(plan[1]?.refused).toBe("STRIPE_KEY is a secret now: remove it first, or make this a secret too.");
    const s = settle(plan, { DATABASE_URL: "move", STRIPE_KEY: "out" }, [], {});
    expect(s).toEqual({ changes: [{ name: "DATABASE_URL", lane: "secret", value: "postgres://app:madeup@db/app", move: true }], leftOut: 1, unanswered: 0, stopped: false });
    // A move asked of one with nothing to move is no answer; and a server that keeps no secrets offers none.
    expect(settle(plan, { STRIPE_KEY: "move" }, [], {}).unanswered).toBe(2);
    expect(planOf(parsed.entries, { ...held, keeps_secrets: false }, {})[0]?.moves).toBe(false);
  });

  it("keeps a name that is a secret now a secret, though nothing about it looks like one, and refuses it only made a variable", () => {
    const parsed = parseDotenv("APP_MODE=fast\n");
    const held = now({ secrets: [{ name: "APP_MODE", delivery: "direct" }] });
    expect(planOf(parsed.entries, held, {})[0]).toMatchObject({ name: "APP_MODE", lane: "secret", routed: "it is one now", refused: "", moves: false, keeps: false });
    expect(planOf(parsed.entries, held, { APP_MODE: "variable" })[0]?.refused).toBe("APP_MODE is a secret now: remove it first, or make this a secret too.");
  });

  it("refuses a secret on a server that keeps none", () => {
    const plan = planOf(parseDotenv("GITHUB_TOKEN=x\nPORT=1\n").entries, now({ keeps_secrets: false }), {});
    expect(plan[0]?.refused).toBe("This server keeps no secrets, so it can't be saved as one.");
    expect(plan[1]?.refused).toBe("");
    expect(planOf(parseDotenv("GITHUB_TOKEN=x\n").entries, now({ keeps_secrets: false }), { GITHUB_TOKEN: "variable" })[0]?.refused).toBe("");
  });

  it("saves nothing until every refused entry and every line not read has an answer, and leaves out only what the person said", () => {
    const parsed = parseDotenv("PORT=8080\nOPENAI_API_KEY=sk-madeup\nPATH=/x\nno equals here\nGITHUB_TOKEN=ghp_madeup\n");
    const plan = planOf(parsed.entries, now(), {});
    expect(settle(plan, {}, parsed.unread, {})).toEqual({
      changes: [
        { name: "PORT", lane: "variable", value: "8080" },
        { name: "GITHUB_TOKEN", lane: "secret", value: "ghp_madeup" },
      ],
      leftOut: 0,
      unanswered: 3,
      stopped: false,
    });
    // A rename asked of an entry with no name to offer is no answer.
    expect(settle(plan, { PATH: "rename" }, parsed.unread, {}).unanswered).toBe(3);
    const all = settle(plan, { OPENAI_API_KEY: "rename", PATH: "out" }, parsed.unread, { 4: true });
    expect(all.unanswered).toBe(0);
    expect(all.leftOut).toBe(2);
    expect(all.changes.map((c) => c.name)).toEqual(["PORT", "MYAPP_OPENAI_API_KEY", "GITHUB_TOKEN"]);
    expect(all.changes[1]).toEqual({ name: "MYAPP_OPENAI_API_KEY", lane: "secret", value: "sk-madeup" });
  });

  it("can't be saved after a quote that never closes, whatever is answered", () => {
    const parsed = parseDotenv('A=1\nK="never\nB=2\n');
    const s = settle(planOf(parsed.entries, now(), {}), {}, parsed.unread, { 2: true });
    expect(s.stopped).toBe(true);
    expect(s.leftOut).toBe(0);
  });

  it("says the server's refusals in its words", () => {
    const f = (code: string, message: string) => envRefusal({ kind: "refused", status: 409, code, message, retryAfter: null });
    expect(f("stale", "…").stale).toBe(true);
    expect(f("other_lane", "nothing was changed: PORT is a variable; remove it first").detail).toBe("PORT is a variable; remove it first.");
    expect(f("no_logins", "…").title).toBe("This server keeps no secrets.");
  });
});

describe("a Brokered secret in the console", () => {
  const brokered: EnvEntry = { name: "STRIPE_KEY", delivery: "brokered", placeholder: "mend_sec_abcdefghijklmnopqrstuvwx", header: "authorization", hosts: ["api.stripe.com", "files.stripe.com"], ports: [443], methods: ["GET"], paths: ["/v1/"] };
  it("says where it goes in the words mend env uses, and each host the policy does not reach", () => {
    expect(deliveryWords(brokered)).toBe("Brokered, as mend_sec_abcdefghijklmnopqrstuvwx, in the authorization header to api.stripe.com, files.stripe.com, for GET and paths /v1/.");
    expect(reachWords({ name: "K", header: "x-api-key", hosts: ["a.example"], ports: [8443] })).toBe("in the x-api-key header to a.example on port 8443, for any method and any path");
    expect(deliveryWords({ ...brokered, unreached: ["files.stripe.com"] })).toContain("does not reach files.stripe.com now, so the proxy sends it nowhere there.");
    expect(deliveryWords({ name: "D", delivery: "direct" })).toBe("Direct: in the environment of the agent and what it runs.");
  });
  it("is replaced or imported with no delivery, so the server keeps it Brokered", () => {
    const plan = planOf(parseDotenv("STRIPE_KEY=sk_madeup_rotated_0001\n").entries, now({ secrets: [brokered] }), {});
    const s = settle(plan, {}, [], {});
    expect(s.changes).toEqual([{ name: "STRIPE_KEY", lane: "secret", value: "sk_madeup_rotated_0001" }]);
    expect(s.changes.every((c) => !("delivery" in c))).toBe(true);
  });
});
