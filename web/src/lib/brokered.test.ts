import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { DIRECT, goesSentence, headerShown, hostsOf, listOf, looksLikeKey, normalized, portsOf, type Reach, reachOf, ruleProblem, sameReach, sendsAs, standInValue, standInValueProblem, unreachedBy, valueNeeded } from "./brokered.ts";

interface CaseReach {
  readonly brokered: boolean;
  readonly header?: string;
  readonly hosts?: ReadonlyArray<string>;
  readonly ports?: ReadonlyArray<number>;
  readonly methods?: ReadonlyArray<string>;
  readonly paths?: ReadonlyArray<string>;
}
const cases = JSON.parse(readFileSync(join(process.cwd(), "..", "pkg", "projectenv", "testdata", "reach.json"), "utf8")) as { cases: ReadonlyArray<{ case: string; old: CaseReach; new: CaseReach; why: string }> };
const reach = (c: CaseReach): Reach => ({ brokered: c.brokered, header: c.header ?? "", hosts: c.hosts ?? [], ports: c.ports ?? [], methods: c.methods ?? [], paths: c.paths ?? [] });

describe("whether a change of where a secret goes needs its value, from the cases pkg/projectenv's tests read", () => {
  it("has them", () => expect(cases.cases.length).toBeGreaterThanOrEqual(14));
  for (const c of cases.cases) {
    it(c.case, () => expect(valueNeeded(reach(c.old), reach(c.new))).toBe(c.why));
  }
});

const stripe: Reach = { brokered: true, header: "Authorization", hosts: ["API.stripe.com"], ports: [], methods: ["get"], paths: [] };

describe("a secret kept from the agent, as it is typed", () => {
  it("is kept as the server keeps a rule", () => {
    expect(normalized(stripe)).toEqual({ brokered: true, header: "authorization", hosts: ["api.stripe.com"], ports: [443], methods: ["GET"], paths: [] });
    expect(normalized(DIRECT)).toEqual(DIRECT);
    expect(sameReach(stripe, { ...stripe, ports: [443], hosts: ["api.stripe.com"] })).toBe(true);
    expect(reachOf({ name: "K", delivery: "brokered", header: "authorization", hosts: ["api.stripe.com"], ports: [443] })).toEqual({ brokered: true, header: "authorization", hosts: ["api.stripe.com"], ports: [443], methods: [], paths: [] });
  });

  it("reads lists and ports as typed, and says what isn't one", () => {
    expect(listOf("api.stripe.com, files.stripe.com\nx.test")).toEqual(["api.stripe.com", "files.stripe.com", "x.test"]);
    expect(portsOf("443, 8443")).toEqual({ ports: [443, 8443], wrong: "" });
    expect(portsOf("443, http").wrong).toBe("http isn't a port: a port is a number from 1 to 65535");
  });

  it("takes the host of a web address pasted whole, and never its path", () => {
    expect(hostsOf("https://api.stripe.com/v1/charges, files.stripe.com")).toEqual({ hosts: ["api.stripe.com", "files.stripe.com"], taken: ["api.stripe.com"] });
    expect(hostsOf("api.stripe.com/v1")).toEqual({ hosts: ["api.stripe.com"], taken: ["api.stripe.com"] });
    expect(hostsOf("api.stripe.com")).toEqual({ hosts: ["api.stripe.com"], taken: [] });
  });

  it("says a header capitalised, as mend env does", () => {
    expect(headerShown("authorization")).toBe("Authorization");
    expect(headerShown("x-api-key")).toBe("X-Api-Key");
  });

  it("says a rule the proxy would refuse", () => {
    expect(ruleProblem(stripe)).toBe("");
    expect(ruleProblem({ ...stripe, hosts: [] })).toBe("a host is needed: the API this key is for, such as api.stripe.com");
    expect(ruleProblem({ ...stripe, hosts: ["*.stripe.com"] })).toBe("*.stripe.com: a host is an exact name, with no wildcard");
    expect(ruleProblem({ ...stripe, hosts: ["10.0.0.1"] })).toBe("10.0.0.1: a host is a name, never an address");
    expect(ruleProblem({ ...stripe, header: "Host" })).toBe("Host frames or routes a request: a secret can't go in it");
    expect(ruleProblem({ ...stripe, paths: ["v1"] })).toBe("v1: a path starts with /, such as /v1/");
  });

  it("says as it is typed a value the proxy would refuse", () => {
    expect(standInValueProblem("")).toBe("");
    expect(standInValueProblem("short")).toBe("a value kept from the agent is at least 8 bytes");
    expect(standInValueProblem("sk_test_madeup_long")).toBe("");
    expect(standInValueProblem("sk_test\nmadeup")).toBe("a value kept from the agent is one line: it goes in one header");
    // One final line break, as a key pasted from a terminal brings, is taken off, as mend env set does; only one.
    expect(standInValue("sk_test_madeup_0123\n")).toBe("sk_test_madeup_0123");
    expect(standInValue("sk_test_madeup_0123\r\n")).toBe("sk_test_madeup_0123");
    expect(standInValue("sk_test_madeup_0123")).toBe("sk_test_madeup_0123");
    expect(standInValueProblem("sk_test_madeup_0123\n")).toBe("");
    expect(standInValueProblem("sk_test_madeup_0123\n\n")).toBe("a value kept from the agent is one line: it goes in one header");
  });

  it("notices a name like an API key's or a token's", () => {
    for (const n of ["STRIPE_API_KEY", "OPENAI_APIKEY", "GITHUB_TOKEN", "AWS_SECRET_KEY", "GITLAB_PAT"]) expect(looksLikeKey(n), n).toBe(true);
    for (const n of ["PORT", "DATABASE_URL", "TOKENIZER_MODEL"]) expect(looksLikeKey(n), n).toBe(false);
  });

  it("shows how the app sends the stand-in, after Bearer only in Authorization", () => {
    expect(sendsAs("Authorization", "STRIPE_SECRET_KEY")).toBe("Authorization: Bearer $STRIPE_SECRET_KEY");
    expect(sendsAs("authorization", "K")).toBe("Authorization: Bearer $K");
    expect(sendsAs("X-Api-Key", "STRIPE_SECRET_KEY")).toBe("X-Api-Key: $STRIPE_SECRET_KEY");
    expect(sendsAs("x-api-key", "K")).toBe("X-Api-Key: $K");
  });

  it("says where the value will go in one sentence", () => {
    expect(goesSentence(stripe)).toBe("As mend_sec_… (made when it's saved), in the Authorization header to api.stripe.com, on port 443, for GET and any path.");
    expect(goesSentence({ ...stripe, ports: [443, 8443], methods: [], paths: ["/v1/"] }, "mend_sec_abc")).toBe("As mend_sec_abc, in the Authorization header to api.stripe.com, on ports 443 and 8443, for any method and paths under /v1/.");
  });

  it("finds each host a Restricted policy doesn't reach on every port", () => {
    const policy = { project: "p", mode: "restricted", revision: 1, hosts: [{ host: "api.stripe.com" }, { host: "files.stripe.com", ports: [8443] }] };
    expect(unreachedBy({ ...stripe, hosts: ["api.stripe.com", "files.stripe.com", "other.test"] }, policy)).toEqual(["files.stripe.com", "other.test"]);
    expect(unreachedBy(stripe, { ...policy, mode: "standard" })).toEqual([]);
  });
});
