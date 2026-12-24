import { Schema } from "effect";
import { describe, expect, it } from "vitest";

import {
  applyDiscovery,
  beginDiscovery,
  discoveryPrompt,
  discoveryReply,
  reviewDiscovery,
} from "./feature-discovery.ts";
import { featureHref } from "./feature-links.ts";
import { reconcile } from "./feature-map-model.ts";
import { FeatureMap, emptyFeatureMap, type FeatureMapSnapshot } from "./feature-map.ts";

const uid = () => crypto.randomUUID();
const commit = "a".repeat(40);
const scan = {
  key: uid(),
  session: uid(),
  owner: "alex",
  branch: "main",
  harness: "codex" as const,
};
const initial = { ...emptyFeatureMap, discovery: scan };
const evidence = {
  files: ["src/checkout.ts"],
  routes: ["/buy"],
  services: ["payments"],
  verify: "Pay for an item and open the receipt.",
};
const add = {
  _tag: "Add",
  name: "Checkout",
  area: "Payments",
  description: "Pay for items",
  evidence,
};
const reply = (...changes: unknown[]) => JSON.stringify({ changes });

const open = (href: string) => featureHref("git@github.com:team/orders.git", "dev", href);

describe("feature discovery", () => {
  it("only adds explicitly reviewed, supported links and never creates missing features or cycles", () => {
    const link = {
      _tag: "Link",
      from: "Refunds",
      requires: "Checkout",
      reason: "Refunds require an order.",
      files: ["src/refund.ts"],
    };
    const report = reply(
      link,
      add,
      { ...add, name: "Refunds" },
      link,
      { ...link, requires: "Unknown" },
      { ...link, requires: "Refunds" },
    );
    const rows = reviewDiscovery(initial, report).rows;
    expect(rows?.map((r) => r.title)).toEqual([
      "Payments / Checkout",
      "Payments / Refunds",
      "Refunds requires Checkout",
    ]);
    const selected = rows?.map((r) => r.key) ?? [];
    expect(() => applyDiscovery(initial, report, selected.slice(1), commit, uid)).toThrow(
      "Keep both",
    );
    expect(
      applyDiscovery(initial, report, selected.slice(0, 2), commit, uid).features[1]?.requires,
    ).toEqual([]);
    const base = applyDiscovery(initial, report, selected, commit, uid);
    const [order, refund] = base.features;
    if (!order || !refund) throw new Error("Missing endpoints");
    expect(refund.requires).toEqual([order.id]);
    expect(Schema.is(FeatureMap)(base)).toBe(true);
    expect(discoveryPrompt(base)).toContain('"requires":["' + order.id + '"]');
    expect(
      reviewDiscovery(
        base,
        reply(
          { ...link, from: order.id, requires: refund.id },
          { ...link, from: refund.id, requires: order.id },
        ),
      ).skipped,
    ).toBe(2);
    const reverse = reply(add, { ...add, name: "Refunds" }, link, {
      ...link,
      from: "Checkout",
      requires: "Refunds",
    });
    expect(() =>
      applyDiscovery(
        initial,
        reverse,
        reviewDiscovery(initial, reverse).rows?.map((r) => r.key) ?? [],
        commit,
        uid,
      ),
    ).toThrow("circular");
    const another = { ...link, from: refund.id, requires: "Billing" };
    const mixed = reply(
      another,
      { ...add, name: "Billing" },
      { _tag: "Archive", id: refund.id, reason: "Removed" },
    );
    const current = { ...base, discovery: scan };
    const choices = reviewDiscovery(current, mixed).rows?.map((r) => r.key) ?? [];
    expect(() => applyDiscovery(current, mixed, choices, commit, uid)).toThrow("Keep both");
    const result = applyDiscovery(
      current,
      mixed,
      choices.filter((key) => key !== refund.id),
      commit,
      uid,
    );
    expect(result.features[1]?.requires).toEqual([order.id, result.features[2]?.id]);
  });
  it("resolves source and guide links from the setup file without opening arbitrary schemes", () => {
    expect(open("../src/list%20orders.ts#L42")).toBe(
      "https://github.com/team/orders/blob/dev/src/list%20orders.ts#L42",
    );
    expect(open("verify.md#orders")).toBe(
      "https://github.com/team/orders/blob/dev/.mend/verify.md#orders",
    );
    expect(open("https://docs.example.org")).toBe("https://docs.example.org");
    expect(featureHref(null, "dev", "verify.md")).toBeNull();
    for (const url of [
      "javascript:alert(1)",
      "//wrong.site",
      "file:///etc/hosts",
      "%ZZ",
      "%2e%2e%2fonce",
    ])
      expect(open(url)).toBeNull();
  });

  it("uses the last complete report, retaining only selected features and allowed evidence", async () => {
    const report = reply(
      { ...add, requires: [uid()], evidence: { ...evidence, session: uid(), secret: "drop" } },
      { ...add, name: "Refunds", area: "Returns" },
    );
    const item = { turnId: "second", kind: "assistant-message", status: "completed", text: report };
    const previous = { id: "first", ordinal: 1, status: "completed" };
    const turn = { id: "second", ordinal: 2, status: "running" };
    const read = async () => ({
      items: [
        { ...item, text: "progress" },
        item,
        { ...item, status: "running", text: "partial" },
        { ...item, turnId: "first", text: "older" },
      ],
    });
    expect(await discoveryReply([turn, previous], read)).toBeNull();
    expect(await discoveryReply([{ ...turn, status: "completed" }, previous], read)).toBe(report);
    await expect(discoveryReply([{ ...turn, status: "interrupted" }], read)).rejects.toThrow(
      "ended without a report",
    );
    const map = applyDiscovery(
      initial,
      "```json\n" + report + "\n```",
      ["add:checkout"],
      commit,
      uid,
    );
    expect(Schema.is(FeatureMap)(map)).toBe(true);
    expect(map.areas.map((a) => a.name)).toEqual(["Payments"]);
    expect(map.features).toHaveLength(1);
    expect(map.features[0]?.evidence).toEqual({ ...evidence, session: scan.session, commit });
    expect(map.features[0]?.requires).toEqual([]);
    expect(map.discovery).toBeNull();
    expect(discoveryPrompt(map)).toContain("git diff --name-status " + commit + " HEAD");
  });

  it("keeps curated names, links, releases and workflows across an update and reversible archive", () => {
    const base = applyDiscovery(
      initial,
      reply(add, { ...add, name: "Refunds", area: "payments" }),
      ["add:checkout", "add:refunds"],
      commit,
      uid,
    );
    const [checkout, refund] = base.features;
    if (!checkout || !refund) throw new Error("Missing additions");
    const mine = {
      ...checkout,
      name: "Buy now",
      requires: [refund.id],
      release: "v1",
      preset: "Build" as const,
    };
    const map = { ...base, discovery: scan, features: [mine, refund], dismissed: ["Receipts"] };
    const report = reply(
      add,
      { ...add, name: "receipts" },
      { _tag: "Update", id: mine.id, reason: "New flow", description: "Pay by card", evidence },
      { _tag: "Archive", id: refund.id, reason: "Route removed" },
    );
    expect(reviewDiscovery(map, report).skipped).toBe(2);
    const next = applyDiscovery(map, report, [mine.id], "b".repeat(40), uid);
    expect(next.areas).toHaveLength(1);
    expect(next.features[0]).toMatchObject({
      ...mine,
      description: "Pay by card",
      updatedAt: expect.any(Number),
      evidence: { ...evidence, commit: "b".repeat(40) },
    });
    expect(next.features[1]).toEqual(refund);
    const archived = applyDiscovery(map, report, [refund.id], commit, uid);
    expect(archived.features[1]?.archived).toBe(true);
    expect(archived.features[0]).toEqual(mine);
    expect(reviewDiscovery(archived, report).skipped).toBe(3);
    expect(reconcile(map, { ...map, defaultModel: "custom" }, next).map).toEqual({
      ...next,
      defaultModel: "custom",
    });
  });

  it("refuses bad or ambiguous replies and never infers deletion from missing entries", () => {
    for (const text of [
      "oops",
      reply(add, add),
      reply({ ...add, evidence: { ...evidence, files: [] } }),
      reply({ _tag: "Delete", id: uid() }),
    ])
      expect(reviewDiscovery(initial, text).error).toBeTruthy();
    const map = applyDiscovery(initial, reply(add), ["add:checkout"], commit, uid);
    expect(applyDiscovery({ ...map, discovery: scan }, reply(), [], commit, uid).features).toEqual(
      map.features,
    );
    expect(() => applyDiscovery(initial, reply(), ["add:checkout"], commit, uid)).toThrow();
  });

  it("reserves before launch, resumes a lost response and keeps concurrent edits", async () => {
    let current: FeatureMapSnapshot = { revision: 0, map: emptyFeatureMap };
    const request = { ...scan, session: null };
    const actions = {
      save: async (base: FeatureMapSnapshot, map: FeatureMap) => {
        if (base.revision !== current.revision) throw new Error("stale");
        current = { revision: base.revision + 1, map };
        return current;
      },
      read: async () => current,
      start: async () => {
        expect(current.map.discovery).toEqual(request);
        throw new Error("offline");
      },
    };
    const original = current;
    await expect(beginDiscovery(original, request, actions)).rejects.toThrow("offline");
    await expect(beginDiscovery(original, request, actions)).rejects.toThrow("stale");
    await beginDiscovery(current, request, {
      ...actions,
      start: async () => {
        await actions.save(current, { ...current.map, defaultModel: "custom" });
        return { id: scan.session };
      },
    });
    expect(current.map).toMatchObject({ defaultModel: "custom", discovery: scan, features: [] });
    await expect(beginDiscovery(current, request, actions)).rejects.toThrow("Discovery changed");
  });

  it("supports full rescans with Linear projects/issues, area realignment and Linear issue linking", () => {
    const base = applyDiscovery(initial, reply(add), ["add:checkout"], commit, uid);
    const existing = base.features[0];
    if (!existing) throw new Error("Missing feature");

    const linear = {
      teamKey: "UP",
      teamName: "Product",
      projectName: "Launch",
      projects: [{ name: "Checkout v2", state: "started" }],
      issues: [
        {
          identifier: "UP-42",
          title: "Support card payments",
          stateName: "In Progress",
          stateType: "started",
          priorityLabel: "High",
          labels: ["payments"],
          url: "https://linear.app/up/issue/UP-42",
        },
        {
          identifier: "UP-51",
          title: "Add subscription invoices",
          stateName: "Todo",
          stateType: "unstarted",
          priorityLabel: "Medium",
          labels: ["billing"],
          url: "https://linear.app/up/issue/UP-51",
        },
      ],
    };

    const prompt = discoveryPrompt(base, { fullRescan: true, linear });
    expect(prompt).toContain("Full rescan requested");
    expect(prompt).toContain("linear MCP server");
    expect(prompt).toContain("Checkout v2");
    expect(prompt).toContain("UP-42");
    expect(prompt).not.toContain("git diff --name-status");

    const mapWithManual = {
      ...base,
      discovery: scan,
      features: [
        {
          ...existing,
          externalIssues: [{ source: "github" as const, key: "#99", title: "GH issue" }],
        },
      ],
    };
    const report = reply(
      {
        _tag: "Update",
        id: existing.id,
        reason: "Move under Checkout v2 and link UP-42",
        area: "Checkout v2",
        description: "Pay by card or wallet",
        externalIssues: [
          {
            source: "linear",
            key: "up-42",
            title: "Support card payments",
            url: "https://linear.app/up/issue/UP-42",
            state: "In Progress",
          },
        ],
        evidence,
      },
      {
        _tag: "Add",
        name: "Invoices",
        area: "Billing",
        description: "Download subscription invoices",
        externalIssues: [
          {
            source: "linear",
            key: "UP-51",
            title: "Add subscription invoices",
            url: "https://linear.app/up/issue/UP-51",
            state: "Todo",
          },
        ],
        evidence,
      },
    );
    const reviewed = reviewDiscovery(mapWithManual, report);
    expect(reviewed.error).toBeUndefined();
    expect(reviewed.rows?.[0]?.previousArea).toBe("Payments");
    expect(reviewed.rows?.[0]?.proposedArea).toBe("Checkout v2");

    const applied = applyDiscovery(
      mapWithManual,
      report,
      reviewed.rows?.map((r) => r.key) ?? [],
      "b".repeat(40),
      uid,
    );
    expect(Schema.is(FeatureMap)(applied)).toBe(true);
    const updatedFeature = applied.features.find((f) => f.id === existing.id);
    const addedFeature = applied.features.find((f) => f.name === "Invoices");
    expect(applied.areas.find((a) => a.id === updatedFeature?.area)?.name).toBe("Checkout v2");
    expect(updatedFeature?.externalIssues).toEqual([
      { source: "github", key: "#99", title: "GH issue" },
      {
        source: "linear",
        key: "UP-42",
        title: "Support card payments",
        url: "https://linear.app/up/issue/UP-42",
        state: "In Progress",
      },
    ]);
    expect(addedFeature?.externalIssues).toEqual([
      {
        source: "linear",
        key: "UP-51",
        title: "Add subscription invoices",
        url: "https://linear.app/up/issue/UP-51",
        state: "Todo",
      },
    ]);
  });
});
