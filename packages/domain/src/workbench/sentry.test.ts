import { describe, expect, it } from "vitest";

import {
  isSameSentryOrganization,
  missingSentryScopes,
  normalizeSentryUrl,
  sentryConnectionIssue,
  sentryMappingIssue,
  sentryTokenCanWrite,
} from "./sentry.ts";

describe("normalizeSentryUrl", () => {
  it("keeps Sentry Cloud's addresses and a server of the organization's own as https origins", () => {
    for (const [typed, kept] of [
      ["https://sentry.io/", "https://sentry.io"],
      ["https://de.sentry.io", "https://de.sentry.io"],
      ["sentry.example.com", "https://sentry.example.com"],
      ["https://Sentry.Example.com:9443", "https://sentry.example.com:9443"],
      // Self-hosted Sentry often has only a private address.
      ["https://10.0.4.12", "https://10.0.4.12"],
      ["https://sentry.corp.internal", "https://sentry.corp.internal"],
    ] as const) {
      expect(normalizeSentryUrl(typed)).toEqual({ ok: true, url: kept });
    }
  });

  it("refuses Mend's own machine, cloud metadata, plain http and anything beyond an origin", () => {
    for (const refused of [
      "",
      "http://sentry.example.com",
      "https://user:pass@sentry.example.com",
      "https://sentry.example.com/acme",
      "https://sentry.example.com?x=1",
      "https://localhost",
      "https://127.0.0.1",
      // The URL parser turns these into 127.0.0.1 and 169.254.169.254.
      "https://2130706433",
      "https://0xa9fea9fe",
      "https://169.254.169.254",
      "https://[::1]",
      "https://metadata.google.internal",
      "https://sentry",
      // An organization's own subdomain is Sentry Cloud, whose API is not there.
      "https://acme.sentry.io",
    ]) {
      expect(normalizeSentryUrl(refused).ok, refused).toBe(false);
    }
  });
});

describe("isSameSentryOrganization", () => {
  it("takes Sentry Cloud's regions as one server, and two servers or two slugs as different", () => {
    const acme = { url: "https://sentry.io", organizationSlug: "acme" };
    const own = { ...acme, url: "https://sentry.acme.example" };
    expect(isSameSentryOrganization(acme, { ...acme, url: "https://us.sentry.io" })).toBe(true);
    expect(isSameSentryOrganization(own, own)).toBe(true);
    expect(isSameSentryOrganization(acme, own)).toBe(false);
    expect(isSameSentryOrganization(acme, { ...acme, organizationSlug: "other" })).toBe(false);
  });
});

describe("Sentry token scopes", () => {
  it("counts a wider scope as the narrower ones it covers", () => {
    expect(missingSentryScopes(["org:read", "project:read", "event:read"])).toEqual([]);
    expect(missingSentryScopes(["org:admin", "project:write", "event:admin"])).toEqual([]);
    expect(missingSentryScopes(["org:read", "event:read"])).toEqual(["project:read"]);
    // What an organization auth token holds, and all it can hold.
    expect(missingSentryScopes(["org:ci"])).toEqual(["org:read", "project:read", "event:read"]);
  });

  it("needs event:write or event:admin to change issues", () => {
    expect(sentryTokenCanWrite(["org:admin", "event:read"])).toBe(false);
    expect(sentryTokenCanWrite(["event:write"])).toBe(true);
    expect(sentryTokenCanWrite(["event:admin"])).toBe(true);
  });
});

describe("what a person enters", () => {
  const connection = { url: "https://sentry.io", organizationSlug: "acme", token: "sntryu_abc" };

  it("takes a slug and a token, and refuses text that is neither", () => {
    expect(sentryConnectionIssue(connection)).toBeNull();
    expect(sentryConnectionIssue({ ...connection, organizationSlug: "acme/web" })).not.toBeNull();
    expect(sentryConnectionIssue({ ...connection, organizationSlug: "--skills" })).not.toBeNull();
    expect(sentryConnectionIssue({ ...connection, token: "two words" })).not.toBeNull();
    expect(sentryConnectionIssue({ ...connection, token: "tok\u200ben" })).not.toBeNull();
  });

  it("takes no projects, up to twenty distinct ones, and an environment Sentry would take", () => {
    const mapping = {
      sentryProjectSlugs: ["checkout-api", "checkout-web"],
      environment: "production",
      runtimeHealthEnabled: true,
    };
    expect(sentryMappingIssue(mapping)).toBeNull();
    expect(
      sentryMappingIssue({ ...mapping, sentryProjectSlugs: [], environment: null }),
    ).toBeNull();
    const many = Array.from({ length: 21 }, (_, at) => `p${at}`);
    expect(sentryMappingIssue({ ...mapping, sentryProjectSlugs: many.slice(1) })).toBeNull();
    expect(sentryMappingIssue({ ...mapping, sentryProjectSlugs: many })).not.toBeNull();
    expect(sentryMappingIssue({ ...mapping, sentryProjectSlugs: ["a", "a"] })).not.toBeNull();
    expect(sentryMappingIssue({ ...mapping, sentryProjectSlugs: ["a`b"] })).not.toBeNull();
    expect(sentryMappingIssue({ ...mapping, environment: "a/b" })).not.toBeNull();
    expect(sentryMappingIssue({ ...mapping, environment: "a\nb" })).not.toBeNull();
    expect(sentryMappingIssue({ ...mapping, environment: "a`b" })).not.toBeNull();
  });
});
