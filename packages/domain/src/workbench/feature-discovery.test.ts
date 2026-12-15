import { Schema } from "effect";
import { describe, expect, it } from "vitest";

import {
  applyDiscovery,
  beginDiscovery,
  discoveryPrompt,
  discoveryReply,
  reviewDiscovery,
} from "./feature-discovery.ts";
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

describe("feature discovery", () => {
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
});
