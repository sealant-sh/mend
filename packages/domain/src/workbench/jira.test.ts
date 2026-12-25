import { describe, expect, it } from "vitest";

import { jiraConnectionIssue, jiraMappingIssue, normalizeJiraSiteUrl } from "./jira.ts";

describe("Jira domain validators", () => {
  it("normalizes valid HTTPS Jira Cloud site URLs and rejects unsafe or malformed ones", () => {
    expect(normalizeJiraSiteUrl("https://acme.atlassian.net/")).toEqual({
      ok: true,
      url: "https://acme.atlassian.net",
    });
    expect(normalizeJiraSiteUrl("acme.atlassian.net")).toEqual({
      ok: true,
      url: "https://acme.atlassian.net",
    });

    for (const bad of [
      "",
      "http://acme.atlassian.net",
      "https://user:pass@acme.atlassian.net",
      "https://acme.atlassian.net/jira",
      "https://acme.atlassian.net?foo=1",
      "https://localhost",
      "https://127.0.0.1",
      "https://169.254.169.254",
      "https://jira.internal",
      "https://intranet",
    ]) {
      expect(normalizeJiraSiteUrl(bad).ok).toBe(false);
    }
  });

  it("validates connection credentials and project/epic mappings", () => {
    expect(
      jiraConnectionIssue({
        siteUrl: "https://acme.atlassian.net",
        email: "alice@acme.com",
        token: "ATATT3x_token_value",
      }),
    ).toBeNull();
    expect(
      jiraConnectionIssue({
        siteUrl: "https://acme.atlassian.net",
        email: "not-an-email",
        token: "ATATT3x_token_value",
      }),
    ).toContain("email");
    expect(
      jiraConnectionIssue({
        siteUrl: "https://acme.atlassian.net",
        email: "alice@acme.com",
        token: "has space",
      }),
    ).toContain("token");

    expect(
      jiraMappingIssue({
        jiraProjectId: "10001",
        jiraProjectKey: "ENG",
        jiraProjectName: "Engineering",
        jiraEpicKey: null,
        jiraEpicSummary: null,
      }),
    ).toBeNull();
    expect(
      jiraMappingIssue({
        jiraProjectId: "",
        jiraProjectKey: "ENG",
        jiraProjectName: "Engineering",
        jiraEpicKey: null,
        jiraEpicSummary: null,
      }),
    ).toContain("Jira project");
    expect(
      jiraMappingIssue({
        jiraProjectId: "10001",
        jiraProjectKey: "ENG",
        jiraProjectName: "Engineering",
        jiraEpicKey: "ENG-10",
        jiraEpicSummary: null,
      }),
    ).toContain("epic");
  });
});
