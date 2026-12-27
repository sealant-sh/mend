import { Schema } from "effect";
import { describe, expect, it } from "vitest";

import {
  applyFeatureMapSave,
  beginDiscovery,
  restorePreviousFeatureMap,
} from "./feature-discovery.ts";
import {
  applyCharterEdit,
  applyInterviewAnswer,
  applyOutlineAccepted,
  applyOutlineProposal,
  askQuestions,
  cancelDiscovery,
  editOutline,
  type FeatureMapAskInput,
  FeatureMapAskInput as AskSchema,
  readAnswer,
  readOutlineAnswer,
  SKIP_QUESTION,
  START_MAPPING,
} from "./feature-interview.ts";
import {
  type Charter,
  emptyFeatureMap,
  FeatureMap,
  type FeatureMapSnapshot,
  type Outline,
} from "./feature-map.ts";

const uid = () => crypto.randomUUID();
const session = uid();
const commit = "b".repeat(40);

const interviewing = (over: Partial<NonNullable<FeatureMap["discovery"]>> = {}): FeatureMap => ({
  ...emptyFeatureMap,
  discovery: {
    key: uid(),
    owner: "ada",
    branch: "main",
    harness: "codex",
    session,
    mode: "replace",
    phase: "questions",
    previousCharter: null,
    ...over,
  },
});

const slicing: FeatureMapAskInput = {
  topic: "Slicing",
  question: "How does your team slice this repository?",
  facts: ["41 of the last 50 pull request titles start with Checkout, Refunds or Admin."],
  options: [
    { label: "By team", description: "From CODEOWNERS" },
    {
      label: "By product domain",
      recommended: true,
      outline: [
        { name: "Checkout", features: ["Cart totals"] },
        { name: "Refunds", features: ["Partial refunds"] },
      ],
    },
  ],
};

const scope: FeatureMapAskInput = {
  topic: "scope",
  question: "What should the map leave out?",
  facts: ["apps/marketing-site has no product code."],
  options: [
    {
      label: "Leave out apps/marketing-site",
      recommended: true,
      settles: { include: ["apps/api"], exclude: ["apps/marketing-site"] },
    },
  ],
};

const answer = (map: FeatureMap, ask: FeatureMapAskInput, ...values: string[]) => {
  const next = applyInterviewAnswer(map, {
    sessionId: session,
    ask,
    answers: { answer: values },
    now: 10,
  });
  if (next === null) throw new Error("the answer changed nothing");
  return next;
};

const charter = (over: Partial<Charter> = {}): Charter => ({
  settledAt: 1,
  session: uid(),
  scope: { include: [], exclude: [] },
  featureSize: "One screen",
  apis: [],
  queries: { engines: [], exclude: [] },
  answers: [
    { topic: "Feature size", question: "How big?", answer: "One screen", recommended: false },
  ],
  ...over,
});

const outline = (): Outline => ({
  areas: [
    {
      id: "00000000-0000-4000-8000-00000000000a",
      name: "Checkout",
      features: [
        { id: "00000000-0000-4000-8000-000000000001", name: "Cart totals" },
        { id: "00000000-0000-4000-8000-000000000002", name: "Coupons", summary: "Codes." },
      ],
    },
    {
      id: "00000000-0000-4000-8000-00000000000b",
      name: "Refunds",
      features: [{ id: "00000000-0000-4000-8000-000000000003", name: "Partial refunds" }],
    },
  ],
});
const CART = "00000000-0000-4000-8000-000000000001";
const COUPONS = "00000000-0000-4000-8000-000000000002";
const PARTIAL = "00000000-0000-4000-8000-000000000003";
const CHECKOUT = "00000000-0000-4000-8000-00000000000a";
const REFUNDS = "00000000-0000-4000-8000-00000000000b";
const shape = (value: Outline) =>
  Object.fromEntries(value.areas.map((area) => [area.name, area.features.map((f) => f.name)]));

describe("a question's answer", () => {
  it("reads an option with a note, the person's own words and a skip apart", () => {
    expect(readAnswer(slicing, { answer: ["By product domain"] })).toMatchObject({
      recommended: true,
      skipped: false,
      text: "By product domain",
    });
    expect(readAnswer(slicing, { answer: ["by team", "Payments owns refunds"] })).toMatchObject({
      option: { label: "By team" },
      recommended: false,
      text: "By team\nPayments owns refunds",
    });
    expect(readAnswer(slicing, { answer: ["By customer journey"] })).toMatchObject({
      option: null,
      recommended: false,
      words: "By customer journey",
    });
    expect(readAnswer(slicing, { answer: [SKIP_QUESTION] })).toMatchObject({
      option: { label: "By product domain" },
      recommended: true,
      skipped: true,
    });
  });

  it("offers Skip and names the recommendation where only the question itself is shown", () => {
    const [question] = askQuestions(slicing);
    expect(question.options.at(-1)).toMatchObject({ label: SKIP_QUESTION });
    expect(question.options.at(-1)?.description).toContain("By product domain");
    expect(question.options.find((each) => each.label === "By product domain")?.description).toBe(
      "Recommended.",
    );
    expect(question.question).toContain("41 of the last 50 pull request titles");
  });

  it("refuses two options a person could not tell apart, and one named as Skip", () => {
    const [first] = scope.options;
    expect(Schema.is(AskSchema)({ ...scope, options: [first, first] })).toBe(false);
    expect(Schema.is(AskSchema)({ ...scope, options: [{ label: SKIP_QUESTION }] })).toBe(false);
  });
});

describe("the charter", () => {
  it("takes each answer into its own field and keeps a changed answer in its place", () => {
    let map = answer(interviewing(), scope, "Leave out apps/marketing-site");
    map = answer(map, slicing, "By product domain");
    expect(map.charter).toMatchObject({
      session,
      scope: { include: ["apps/api"], exclude: ["apps/marketing-site"] },
      slicing: { kind: "By product domain", areas: ["Checkout", "Refunds"] },
    });
    map = answer(map, { ...scope, options: [{ label: "Map everything" }] }, "Map everything");
    expect(map.charter?.answers.map((each) => [each.topic, each.answer])).toEqual([
      ["scope", "Map everything"],
      ["Slicing", "By product domain"],
    ]);
    expect(Schema.is(FeatureMap)(map)).toBe(true);
  });

  it("is written once however often the same answer is applied, and only by the asking session", () => {
    const input = { sessionId: session, ask: scope, answers: { answer: ["Everything"] }, now: 5 };
    const map = applyInterviewAnswer(interviewing(), input);
    expect(map).not.toBeNull();
    expect(applyInterviewAnswer(map ?? emptyFeatureMap, { ...input, now: 9 })).toBeNull();
    expect(applyInterviewAnswer(interviewing({ session: uid() }), input)).toBeNull();
  });

  it("goes back to the one before when the interview is cancelled, and stays once mapping began", () => {
    const before = charter();
    const settled = answer(
      { ...interviewing({ previousCharter: before }), charter: before },
      slicing,
      "By team",
    );
    expect(cancelDiscovery(settled).charter).toEqual(before);
    expect(cancelDiscovery(answer(interviewing(), slicing, "By team")).charter).toBeUndefined();
    const discovery = settled.discovery;
    if (!discovery) throw new Error("no discovery");
    const mapping: FeatureMap = { ...settled, discovery: { ...discovery, phase: "mapping" } };
    expect(cancelDiscovery(mapping).charter?.slicing?.kind).toBe("By team");
  });

  it("returns with the map it made when a rebuild is undone", () => {
    const before = charter();
    const feature = {
      name: "Cart totals",
      description: "Totals.",
      evidence: { files: ["a.ts"], routes: [], services: [], verify: "Open the cart." },
    };
    const save = (map: FeatureMap) =>
      applyFeatureMapSave(
        map,
        { mode: "replace", features: [feature] },
        { sessionId: session, commit, uid, now: 20 },
      ).map;
    const old: FeatureMap = { ...save(interviewing()), charter: before, previousMap: null };
    const asked = answer(
      { ...old, discovery: interviewing({ previousCharter: before }).discovery ?? null },
      slicing,
      "By team",
    );
    const rebuilt = save(asked);
    expect(rebuilt.charter?.slicing?.kind).toBe("By team");
    expect(restorePreviousFeatureMap(rebuilt).charter).toEqual(before);
  });

  it("starts afresh on a rebuild, and from its answers on a re-grill and an update", async () => {
    const before = charter();
    const began = async (options: Parameters<typeof beginDiscovery>[3]) => {
      let current: FeatureMapSnapshot = {
        revision: 1,
        map: { ...emptyFeatureMap, charter: before },
      };
      let prompt = "";
      await beginDiscovery(
        current,
        { key: uid(), owner: "ada", branch: "main", harness: "codex", session: null },
        {
          save: async (_, map) => (current = { revision: current.revision + 1, map }),
          read: async () => current,
          start: async (text) => {
            prompt = text;
            return { id: session };
          },
        },
        options,
      );
      return { map: current.map, prompt };
    };
    const rebuild = await began({ mode: "replace" });
    expect(rebuild.map.charter).toBeUndefined();
    expect(cancelDiscovery(rebuild.map).charter).toEqual(before);
    const regrill = await began({ mode: "replace", regrill: { revisit: ["Feature size"] } });
    expect(regrill.map).toMatchObject({ charter: before, discovery: { phase: "reading" } });
    expect(regrill.prompt).toContain(JSON.stringify(before));
    const update = await began({ mode: "update" });
    expect(update.map).toMatchObject({ charter: before, discovery: { phase: "mapping" } });
    expect(update.prompt).toContain(JSON.stringify(before));
  });

  it("keeps when it was settled as a person edits it", () => {
    const { settledAt: _at, session: _by, ...edit } = charter({ featureSize: "One capability" });
    const map = applyCharterEdit({ ...emptyFeatureMap, charter: charter() }, edit, 50);
    expect(map?.charter).toMatchObject({
      settledAt: 1,
      editedAt: 50,
      featureSize: "One capability",
    });
    expect(applyCharterEdit(emptyFeatureMap, edit, 50)).toBeNull();
  });
});

describe("the outline", () => {
  const proposal = {
    areas: [
      { name: "Checkout", features: [{ name: "Cart totals" }, { name: "cart totals" }] },
      { name: "checkout", features: [{ name: "Coupons" }] },
    ],
  };

  it("waits for a person, and its accepted areas become the charter's", () => {
    const map = applyOutlineProposal(interviewing(), proposal, { sessionId: session, uid, now: 1 });
    if (map === null) throw new Error("not proposed");
    expect(map.discovery?.phase).toBe("outline");
    expect(shape(map.discovery?.outline ?? { areas: [] })).toEqual({
      Checkout: ["Cart totals", "Coupons"],
    });
    const accepted = applyOutlineAccepted(map, { sessionId: session, now: 2 });
    expect(accepted).toMatchObject({
      discovery: { phase: "mapping" },
      charter: { slicing: { areas: ["Checkout"] } },
    });
    expect(applyOutlineAccepted(accepted ?? map, { sessionId: session, now: 3 })).toBeNull();
    expect(Schema.is(FeatureMap)(accepted)).toBe(true);
  });

  it("starts only on Start mapping by itself: any words ask for a change", () => {
    expect(readOutlineAnswer({ answer: [START_MAPPING] })).toEqual({ accepted: true });
    expect(readOutlineAnswer({ answer: [START_MAPPING, "but drop Coupons"] })).toEqual({
      accepted: false,
      words: "but drop Coupons",
    });
    expect(readOutlineAnswer({ answer: [] }).accepted).toBe(false);
  });

  it("moves, renames, merges and splits, and drops an area left empty", () => {
    const edit = (change: Parameters<typeof editOutline>[1]) =>
      shape(editOutline(outline(), change, uid));
    expect(edit({ kind: "move-feature", feature: PARTIAL, area: CHECKOUT })).toEqual({
      Checkout: ["Cart totals", "Coupons", "Partial refunds"],
    });
    expect(edit({ kind: "move-to-new-area", feature: CART })).toEqual({
      Checkout: ["Coupons"],
      Refunds: ["Partial refunds"],
      "New area": ["Cart totals"],
    });
    expect(edit({ kind: "rename-area", area: REFUNDS, name: " checkout " })).toEqual({
      Checkout: ["Cart totals", "Coupons", "Partial refunds"],
    });
    expect(edit({ kind: "split-feature", feature: CART })).toMatchObject({
      Checkout: ["Cart totals", "Cart totals 2", "Coupons"],
    });
    expect(edit({ kind: "rename-feature", feature: CART, name: "  " })).toEqual(shape(outline()));
  });

  it("says in a merged feature what it took in", () => {
    const merged = editOutline(
      outline(),
      { kind: "merge-features", feature: PARTIAL, into: COUPONS },
      uid,
    );
    expect(shape(merged)).toEqual({ Checkout: ["Cart totals", "Coupons"] });
    expect(merged.areas[0]?.features[1]?.summary).toBe("Codes. Includes Partial refunds.");
  });

  it("never empties itself", () => {
    const only: Outline = { areas: [outline().areas[1] ?? outline().areas[0]!] };
    expect(editOutline(only, { kind: "remove-feature", feature: PARTIAL }, uid)).toEqual(only);
    expect(editOutline(only, { kind: "remove-area", area: REFUNDS }, uid)).toEqual(only);
  });
});
